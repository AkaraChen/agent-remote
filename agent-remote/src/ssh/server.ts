import * as crypto from "node:crypto";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import type { Runtime } from "@botiverse/oar";
import { and, eq } from "drizzle-orm";
import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import { Server as Ssh2Server, utils as sshUtils, type AuthContext, type Connection } from "ssh2";
import {
  serveAcpOverChannel,
  validateAcpExecAdmission,
  type AuthenticatedSshUser,
} from "../acp/gateway.ts";
import {
  computeEffectiveAgents,
  probeHostAgents,
  type AgentProbeFn,
} from "../agents/index.ts";
import { verifyUserPassword } from "../auth/password.ts";
import {
  resolveHostStaticApiKeyForAgent,
  type HostApiKeyResolverFn,
} from "../credentials/index.ts";
import { user, userSshKeys, type AppDatabase } from "../db/index.ts";
import {
  getOrCreateSshHostPrivateKeyPem,
  getServerSettingsRaw,
  getSshHostKeyFingerprint,
  parseJsonStringArray,
} from "../db/settings.ts";
import {
  ACP_AGENTS_EXEC_COMMAND_NAME,
  parseAcpExecCommand,
} from "../engine/command.ts";
import type { SessionProxyTokenStore } from "../proxy/index.ts";

export interface SshRateLimitOptions {
  /** Max failed SSH auth attempts per `${ip}:${username}` window. Default: 10. */
  points?: number;
  /** Max aggregate failed SSH auth attempts per `${ip}` window. Default: max(points * 5, 30). */
  ipPoints?: number;
  /** Window duration in seconds. Default: 60. */
  durationSeconds?: number;
  /** Block duration in seconds after exceeding points. Default: 60. */
  blockDurationSeconds?: number;
}

export interface StartSshGatewayOptions {
  db: AppDatabase;
  host?: string;
  port?: number;
  dataDir: string;
  /** Additional host paths explicitly denied inside sandboxes (e.g. server SQLite DB directory). */
  extraDeniedPaths?: readonly string[];
  runtimes?: readonly Runtime[];
  probeAgents?: AgentProbeFn;
  resolveHostApiKey?: HostApiKeyResolverFn;
  proxyServerPort?: number;
  proxyTokenStore?: SessionProxyTokenStore;
  rateLimit?: SshRateLimitOptions;
  /** Maximum concurrent SSH connections allowed. Default: 128. */
  maxConnections?: number;
  /** Maximum time in ms for a client to complete authentication. Default: 20_000. */
  authTimeoutMs?: number;
  /** Ephemeral local capability, only supplied by the managed DSH gateway. */
  deviceKey?: string;
  directEnabled?: boolean;
  onSessionCleanup?: () => void;
}

export interface SshGatewayServer {
  readonly server: Ssh2Server;
  readonly host: string;
  readonly port: number;
  readonly hostKeyFingerprint: string;
  readonly devicePort?: number;
  setDirectEnabled(enabled: boolean): Promise<void>;
  readonly activeConnectionCount: number;
  injectSocket(stream: Duplex, remoteIp?: string): void;
  close(): Promise<void>;
}

interface ForwardedBind {
  bindAddr: string;
  bindPort: number;
}

const ALLOWED_FORWARD_HOSTS = new Set(["127.0.0.1", "localhost"]);

function timingSafeBufferEqual(a: Buffer, b: Buffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return crypto.timingSafeEqual(a, b);
}

function loadUserForPublicKeyAuth(
  db: AppDatabase,
  username: string,
): { authUser: AuthenticatedSshUser; publicKeys: string[] } | null {
  const normalized = username.trim().toLowerCase();
  if (!normalized) return null;

  const foundUser = db
    .select()
    .from(user)
    .where(eq(user.username, normalized))
    .get();

  if (!foundUser || foundUser.banned) {
    return null;
  }

  const keyRows = db
    .select({ publicKey: userSshKeys.publicKey })
    .from(userSshKeys)
    .where(and(eq(userSshKeys.userId, foundUser.id)))
    .all();

  return {
    authUser: {
      id: foundUser.id,
      username: foundUser.username ?? normalized,
      name: foundUser.name,
      role: foundUser.role ?? "user",
      disabledAgents: parseJsonStringArray(foundUser.disabledAgents),
    },
    publicKeys: keyRows.map((r) => r.publicKey),
  };
}

/**
 * Starts the user-space `ssh2` native ACP v1 gateway server.
 *
 * Security hardening:
 * - Persisted Ed25519 host key stored in SQLite (`server_settings.ssh_host_private_key_pem`).
 * - Argon2id password auth (`verifyUserPassword`) + Ed25519/RSA/ECDSA publickey verification.
 * - Per-`${remoteIp}:${username}` brute-force rate limiting on auth failures.
 * - Strict attack surface minimization: rejects `pty`, `shell`, `sftp`, `x11`,
 *   `auth-agent`, `direct-tcpip` (`tcpip`), and any `exec` other than `agent-remote-acp ...`.
 * - Allows `tcpip-forward` ONLY for `127.0.0.1` / `localhost` (virtual port allocation)
 *   for reverse Machine-as-Tool MCP tunneling via `forwardOut`.
 */
export async function startSshGatewayServer(
  options: StartSshGatewayOptions,
): Promise<SshGatewayServer> {
  const listenHost = options.host ?? "127.0.0.1";
  const listenPort = options.port ?? 2222;

  const hostPrivateKeyPem = getOrCreateSshHostPrivateKeyPem(options.db);
  const hostKeyFingerprint = getSshHostKeyFingerprint(hostPrivateKeyPem);

  const accountPoints = options.rateLimit?.points ?? 10;
  const ipPoints = options.rateLimit?.ipPoints ?? Math.max(accountPoints * 5, 30);
  const durationSeconds = options.rateLimit?.durationSeconds ?? 60;
  const blockDurationSeconds = options.rateLimit?.blockDurationSeconds ?? 60;
  const maxConnections = options.maxConnections ?? 128;
  const authTimeoutMs = options.authTimeoutMs ?? 20_000;

  const authFailLimiter = new RateLimiterMemory({
    points: accountPoints,
    duration: durationSeconds,
    blockDuration: blockDurationSeconds,
  });

  const ipFailLimiter = new RateLimiterMemory({
    points: ipPoints,
    duration: durationSeconds,
    blockDuration: blockDurationSeconds,
  });

  const activeConnections = new Set<Connection>();
  let nextVirtualPort = 40000;

  const allocateVirtualPort = (requestedPort: number, used: Map<number, ForwardedBind>): number => {
    if (requestedPort > 0 && requestedPort <= 65535 && !used.has(requestedPort)) {
      return requestedPort;
    }
    for (let attempts = 0; attempts < 20000; attempts++) {
      const candidate = nextVirtualPort;
      nextVirtualPort = nextVirtualPort >= 59999 ? 40000 : nextVirtualPort + 1;
      if (!used.has(candidate)) {
        return candidate;
      }
    }
    throw new Error("Exhausted virtual reverse-forward ports");
  };

  const directConnections = new Set<Connection>();
  const makeServer = (device?: string) => new Ssh2Server(
    {
      hostKeys: [hostPrivateKeyPem],
      ident: "SSH-2.0-agent-remote",
    },
    (client: Connection, info) => {
      if (activeConnections.size >= maxConnections) {
        client.end();
        return;
      }

      activeConnections.add(client);
      if (!device) directConnections.add(client);
      const remoteIp = info.ip || "unknown";
      let authenticatedUser: AuthenticatedSshUser | null = null;
      const forwards = new Map<number, ForwardedBind>();
      const activeDisposers = new Set<() => Promise<void>>();

      let authTimeout: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        if (!authenticatedUser) {
          client.end();
        }
      }, authTimeoutMs);
      authTimeout.unref?.();

      const clearAuthTimeout = () => {
        if (authTimeout !== null) {
          clearTimeout(authTimeout);
          authTimeout = null;
        }
      };

      const cleanupConnection = () => {
        clearAuthTimeout();
        activeConnections.delete(client);
        directConnections.delete(client);
        forwards.clear();
        for (const dispose of Array.from(activeDisposers)) {
          activeDisposers.delete(dispose);
          void dispose().catch(() => {});
        }
      };

      client.once("close", cleanupConnection);
      client.once("end", cleanupConnection);
      client.on("error", () => {
        cleanupConnection();
      });

      const isRateLimited = async (rateKey: string): Promise<boolean> => {
        const [accountRes, ipRes] = await Promise.all([
          authFailLimiter.get(rateKey),
          ipFailLimiter.get(remoteIp),
        ]);
        if ((accountRes && accountRes.remainingPoints <= 0) || (ipRes && ipRes.remainingPoints <= 0)) {
          return true;
        }
        return false;
      };

      const recordAuthFailure = async (rateKey: string): Promise<void> => {
        await Promise.all([
          authFailLimiter.consume(rateKey, 1).catch((err) => {
            if (!(err instanceof RateLimiterRes)) {
              // Ignore unexpected limiter errors
            }
          }),
          ipFailLimiter.consume(remoteIp, 1).catch((err) => {
            if (!(err instanceof RateLimiterRes)) {
              // Ignore unexpected limiter errors
            }
          }),
        ]);
      };

      const clearAccountFailures = async (rateKey: string): Promise<void> => {
        await authFailLimiter.delete(rateKey).catch(() => {});
      };

      client.on("authentication", (ctx: AuthContext) => {
        void (async () => {
          const username = ctx.username.trim().toLowerCase();
          const rateKey = `${remoteIp}:${username || "_empty"}`;

          // Only the private, authenticated IPC listener sets device. TCP and WS
          // always use the ordinary server, regardless of username or source IP.
          if (device) {
            if (ctx.method !== "none" || username !== "dsh-device") {
              ctx.reject();
              return;
            }
            const id = `dsh-${device}`;
            const now = new Date();
            options.db
              .insert(user)
              .values({
                id,
                name: `DSH ${device.slice(0, 12)}`,
                email: `${id}@device.invalid`,
                role: "user",
                createdAt: now,
                updatedAt: now,
              })
              .onConflictDoNothing()
              .run();
            const row = options.db.select().from(user).where(eq(user.id, id)).get();
            if (!row || row.banned || row.role !== "user") {
              ctx.reject();
              return;
            }
            authenticatedUser = {
              id,
              username,
              name: row.name,
              role: "user",
              disabledAgents: parseJsonStringArray(row.disabledAgents),
            };
            clearAuthTimeout();
            ctx.accept();
            return;
          }

          if (ctx.method === "none") {
            ctx.reject(["publickey", "password"]);
            return;
          }

          if (await isRateLimited(rateKey)) {
            ctx.reject(["publickey", "password"]);
            return;
          }

          if (ctx.method === "password") {
            const verified = await verifyUserPassword(options.db, username, ctx.password);
            if (!verified) {
              await recordAuthFailure(rateKey);
              ctx.reject(["publickey", "password"]);
              return;
            }
            authenticatedUser = {
              id: verified.id,
              username: verified.username,
              name: verified.name,
              role: verified.role,
              disabledAgents: parseJsonStringArray(verified.disabledAgents),
            };
            clearAuthTimeout();
            await clearAccountFailures(rateKey);
            ctx.accept();
            return;
          }

          if (ctx.method === "publickey") {
            const loaded = loadUserForPublicKeyAuth(options.db, username);
            if (!loaded || loaded.publicKeys.length === 0) {
              await recordAuthFailure(rateKey);
              ctx.reject(["publickey", "password"]);
              return;
            }

            let matchedKey: ReturnType<typeof sshUtils.parseKey> | null = null;
            for (const pubKeyStr of loaded.publicKeys) {
              const parsed = sshUtils.parseKey(pubKeyStr);
              if (parsed instanceof Error) continue;
              const candidate = Array.isArray(parsed) ? parsed[0] : parsed;
              if (!candidate) continue;
              if (
                candidate.type === ctx.key.algo &&
                timingSafeBufferEqual(candidate.getPublicSSH(), ctx.key.data)
              ) {
                matchedKey = candidate;
                break;
              }
            }

            if (!matchedKey || matchedKey instanceof Error || Array.isArray(matchedKey)) {
              await recordAuthFailure(rateKey);
              ctx.reject(["publickey", "password"]);
              return;
            }

            // Unsigned probe request: accept so the client proceeds with signed auth.
            if (!ctx.signature || !ctx.blob) {
              ctx.accept();
              return;
            }

            const sigValid = matchedKey.verify(
              ctx.blob,
              ctx.signature,
              ctx.hashAlgo,
            );
            if (sigValid !== true) {
              await recordAuthFailure(rateKey);
              ctx.reject(["publickey", "password"]);
              return;
            }

            authenticatedUser = loaded.authUser;
            clearAuthTimeout();
            await clearAccountFailures(rateKey);
            ctx.accept();
            return;
          }

          ctx.reject(["publickey", "password"]);
        })().catch(() => client.end());
      });

      // Strictly reject client-initiated direct-tcpip forwarding (prevents LAN pivoting).
      client.on("tcpip", (_accept, reject) => {
        reject();
      });

      // Only allow tcpip-forward on loopback (127.0.0.1 / localhost) for reverse MCP tunnel.
      client.on("request", (accept, reject, name, reqInfo) => {
        if (name === "tcpip-forward") {
          const bindAddr = (reqInfo.bindAddr || "").trim().toLowerCase();
          if (!ALLOWED_FORWARD_HOSTS.has(bindAddr)) {
            reject?.();
            return;
          }
          try {
            const allocatedPort = allocateVirtualPort(reqInfo.bindPort, forwards);
            forwards.set(allocatedPort, {
              bindAddr: reqInfo.bindAddr,
              bindPort: allocatedPort,
            });
            if (reqInfo.bindPort === 0) {
              accept?.(allocatedPort);
            } else {
              accept?.();
            }
          } catch {
            reject?.();
          }
          return;
        }

        if (name === "cancel-tcpip-forward") {
          forwards.delete(reqInfo.bindPort);
          accept?.();
          return;
        }

        reject?.();
      });

      client.on("session", (acceptSession) => {
        const session = acceptSession();

        // Explicitly reject all interactive / non-ACP SSH session features.
        session.on("pty", (_accept, reject) => {
          reject?.();
        });
        session.on("shell", (_accept, reject) => {
          reject?.();
        });
        session.on("sftp", (_accept, reject) => {
          reject?.();
        });
        session.on("x11", (_accept, reject) => {
          reject?.();
        });
        session.on("auth-agent", (_accept, reject) => {
          reject?.();
        });

        session.on("exec", (acceptExec, rejectExec, execInfo) => {
          void (async () => {
            if (!authenticatedUser) {
              rejectExec();
              return;
            }

            if (execInfo.command.trim() === ACP_AGENTS_EXEC_COMMAND_NAME) {
              const freshUser = options.db
                .select({
                  banned: user.banned,
                  disabledAgents: user.disabledAgents,
                })
                .from(user)
                .where(eq(user.id, authenticatedUser.id))
                .get();
              if (!freshUser || freshUser.banned) {
                rejectExec();
                return;
              }

              const channel = acceptExec();
              try {
                const probeFn =
                  options.probeAgents ??
                  (() => probeHostAgents({ runtimes: options.runtimes }));
                const resolveHostApiKey =
                  options.resolveHostApiKey ?? resolveHostStaticApiKeyForAgent;
                const [probed, settings] = await Promise.all([
                  probeFn(),
                  Promise.resolve(getServerSettingsRaw(options.db)),
                ]);
                const effectiveDisabled = parseJsonStringArray(
                  freshUser.disabledAgents,
                );
                const agents = computeEffectiveAgents(
                  probed,
                  settings,
                  effectiveDisabled,
                  resolveHostApiKey,
                );
                const payload = JSON.stringify({
                  username: authenticatedUser.username,
                  hostKeyFingerprint,
                  agents,
                });
                channel.write(`${payload}\n`);
                channel.exit(0);
                channel.end();
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                channel.stderr.write(`${message}\n`);
                channel.exit(1);
                channel.end();
              }
              return;
            }

            let parsedCommand;
            try {
              parsedCommand = parseAcpExecCommand(execInfo.command);
            } catch {
              rejectExec();
              return;
            }

            if (!parsedCommand) {
              // Arbitrary exec command: strictly reject.
              rejectExec();
              return;
            }

            // Validate user agent admission & placement policy BEFORE accepting exec channel.
            try {
              await validateAcpExecAdmission({
                db: options.db,
                user: authenticatedUser,
                execCommand: parsedCommand,
                runtimes: options.runtimes,
                probeAgents: options.probeAgents,
                resolveHostApiKey: options.resolveHostApiKey,
              });
            } catch {
              rejectExec();
              return;
            }

            const boundForward =
              parsedCommand.mcpPort !== undefined
                ? forwards.get(parsedCommand.mcpPort)
                : undefined;

            const openReverseStream = (bindAddr: string, bindPort: number): Promise<Duplex> =>
              new Promise((resolve, reject) => {
                client.forwardOut(
                  bindAddr,
                  bindPort,
                  "127.0.0.1",
                  0,
                  (err, stream) => {
                    if (err) {
                      reject(err);
                      return;
                    }
                    resolve(stream);
                  },
                );
              });

            const channel = acceptExec();
            try {
              const gateway = await serveAcpOverChannel({
                channel,
                db: options.db,
                user: authenticatedUser,
                execCommand: parsedCommand,
                dataDir: options.dataDir,
                extraDeniedPaths: options.extraDeniedPaths,
                runtimes: options.runtimes,
                probeAgents: options.probeAgents,
                resolveHostApiKey: options.resolveHostApiKey,
                openReverseStream,
                forwardBindAddr: boundForward?.bindAddr ?? "127.0.0.1",
                proxyServerPort: options.proxyServerPort,
                proxyTokenStore: options.proxyTokenStore,
                onCleanupComplete: options.onSessionCleanup,
              });

              activeDisposers.add(gateway.dispose);
              void gateway.connection.closed.then(() => {
                activeDisposers.delete(gateway.dispose);
                if (!channel.destroyed) {
                  channel.exit(0);
                  channel.end();
                }
              });
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              channel.stderr.write(`${message}\n`);
              channel.exit(1);
              channel.end();
            }
          })();
        });
      });
    },
  );

  const server = makeServer();
  let directPort = 0;
  const setDirectEnabled = async (enabled: boolean) => {
    if (enabled === Boolean(directPort)) return;
    if (!enabled) {
      directPort = 0;
      server.close();
      for (const client of directConnections) client.end();
      return;
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(listenPort, listenHost, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing SSH listening address");
    directPort = addr.port;
  };
  await setDirectEnabled(options.directEnabled ?? true);

  let deviceListener: net.Server | undefined;
  let devicePort: number | undefined;
  if (options.deviceKey && /^[a-f0-9]{64}$/.test(options.deviceKey)) {
    const key = Buffer.from(options.deviceKey, "hex");
    deviceListener = net.createServer((socket) => {
      socket.setNoDelay(true);
      socket.on("error", () => socket.destroy());
      socket.setTimeout(5000, () => socket.destroy());
      // Fixed header: 32 local capability bytes, then 32 bytes of peer identity.
      const receive = () => {
        const header: Buffer | null = socket.read(64);
        if (!header) return;
        socket.off("readable", receive);
        if (header.length !== 64 || !timingSafeBufferEqual(key, header.subarray(0, 32))) {
          socket.destroy();
          return;
        }
        socket.setTimeout(0);
        const isolated = makeServer(header.subarray(32).toString("hex"));
        (isolated as Ssh2Server & { injectSocket(s: Duplex): void }).injectSocket(socket);
      };
      socket.on("readable", receive);
    });
    deviceListener.maxConnections = maxConnections;
    await new Promise<void>((resolve, reject) => {
      deviceListener!.once("error", reject);
      deviceListener!.listen(0, "127.0.0.1", () => resolve());
    });
    devicePort = (deviceListener.address() as net.AddressInfo).port;
  }

  return {
    devicePort,
    server,
    host: listenHost,
    get port() { return directPort; },
    setDirectEnabled,
    hostKeyFingerprint,
    get activeConnectionCount() {
      return activeConnections.size;
    },
    injectSocket(stream: Duplex, remoteIp?: string) {
      if (!directPort) {
        stream.destroy();
        return;
      }
      const socketLike = stream as Duplex & {
        remoteAddress?: string;
        remoteFamily?: string;
        remotePort?: number;
      };
      if (remoteIp && !socketLike.remoteAddress) {
        socketLike.remoteAddress = remoteIp;
      }
      if (socketLike.remoteAddress && !socketLike.remoteFamily) {
        socketLike.remoteFamily = socketLike.remoteAddress.includes(":")
          ? "IPv6"
          : "IPv4";
      }
      const injectable = server as Ssh2Server & {
        injectSocket(socket: Duplex): void;
      };
      injectable.injectSocket(stream);
    },
    async close() {
      deviceListener?.close();
      for (const conn of Array.from(activeConnections)) {
        conn.end();
      }
      activeConnections.clear();
      if (!directPort) return;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
