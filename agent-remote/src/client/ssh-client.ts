import { createInterface } from "node:readline";
import { dshRoutes } from "../engine/dsh-mcp.ts";
import { startLocalMcpRouter, type ClientMcpBridge } from "../engine/mcp-bridge.ts";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { ServedMcpTools } from "@botiverse/oar/mcp";
import { Client as Ssh2Client, type ClientChannel, type ConnectConfig } from "ssh2";
import type { AgentPlacement, EffectiveAgentDto } from "../contracts/index.ts";
import { computeSshKeyFingerprintFromBlob } from "../db/settings.ts";
import {
  ACP_AGENTS_EXEC_COMMAND_NAME,
  formatAcpExecCommand,
  type ToolsLocation,
} from "../engine/command.ts";
import { serveWorkspaceMcp } from "../tools/index.ts";
import { assertSafeClientWorkspaceCwd } from "../tools/workspace-path.ts";
import {
  getSavedHostProfile,
  parseHostPort,
  parseRemoteEndpoint,
  resolveClientConfigPath,
  saveHostProfile,
} from "./config.ts";
import { openWsSshStream, type WsClientDuplex } from "./ws-stream.ts";

export interface SshAuthOptions {
  host: string;
  username: string;
  password?: string;
  identityPath?: string;
  privateKey?: string | Buffer;
  configPath?: string;
  expectedHostKeyFingerprint?: string;
  trustNewHostKey?: boolean;
  bridgeKey?: string;
}

export interface LoginResult {
  host: string;
  username: string;
  hostKeyFingerprint: string;
  configPath: string;
}

const SSH_KEEPALIVE_INTERVAL_MS = 15_000;
const SSH_KEEPALIVE_COUNT_MAX = 4;

function buildSshConnectConfig(
  options: SshAuthOptions,
  onHostKey: (fingerprint: string) => boolean,
  wsStream?: WsClientDuplex | null,
): ConnectConfig {
  const endpoint = parseRemoteEndpoint(options.host);
  const config: ConnectConfig = {
    ...(wsStream
      ? { sock: wsStream }
      : { host: endpoint.host, port: endpoint.port }),
    username: options.username,
    hostVerifier: (key: Buffer) => {
      const fingerprint = computeSshKeyFingerprintFromBlob(key);
      return onHostKey(fingerprint);
    },
    readyTimeout: 15_000,
    keepaliveInterval: SSH_KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX,
  };

  if (options.privateKey) {
    config.privateKey = options.privateKey;
  } else if (options.identityPath) {
    config.privateKey = fs.readFileSync(path.resolve(options.identityPath));
  }

  if (options.password !== undefined) {
    config.password = options.password;
  }

  return config;
}

async function connectSshClient(
  sshClient: Ssh2Client,
  options: SshAuthOptions,
  onHostKey: (fingerprint: string) => boolean,
  getHostKeyError: () => Error | null,
): Promise<WsClientDuplex | null> {
  const endpoint = parseRemoteEndpoint(options.host);
  let wsStream: WsClientDuplex | null = null;
  if (endpoint.transport === "ws") {
    wsStream = await openWsSshStream(endpoint.url);
  }

  const connectConfig = buildSshConnectConfig(
    options.bridgeKey ? { host: options.host, username: "dsh-device" } : options,
    onHostKey,
    wsStream,
  );

  if (options.bridgeKey) {
    if (
      endpoint.transport !== "tcp" ||
      endpoint.host !== "127.0.0.1" ||
      !/^[a-f0-9]{64}$/.test(options.bridgeKey)
    ) {
      throw new Error("Invalid DSH bridge");
    }
    const socket = net.connect(endpoint.port, endpoint.host);
    socket.write(Buffer.from(options.bridgeKey, "hex"));
    connectConfig.sock = socket;
    socket.setNoDelay(true);
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        sshClient.removeAllListeners("ready");
        sshClient.removeAllListeners("error");
      };
      sshClient.once("ready", () => {
        cleanup();
        resolve();
      });
      sshClient.once("error", (err) => {
        cleanup();
        reject(getHostKeyError() ?? err);
      });
      sshClient.connect(connectConfig);
    });
    return wsStream;
  } catch (err) {
    if (wsStream && !wsStream.destroyed) {
      wsStream.destroy();
    }
    throw err;
  }
}

/**
 * Verifies SSH credentials against the remote server, enforces TOFU host key
 * verification, and saves the profile with `0600` permissions.
 */
export async function loginToRemote(options: SshAuthOptions): Promise<LoginResult> {
  const configPath = resolveClientConfigPath(options.configPath);
  const { canonical } = parseHostPort(options.host);
  const existing = getSavedHostProfile(canonical, configPath);

  let observedFingerprint = "";
  let hostKeyError: Error | null = null;

  const sshClient = new Ssh2Client();
  const wsStream = await connectSshClient(
    sshClient,
    options,
    (fingerprint) => {
      observedFingerprint = fingerprint;
      if (
        options.expectedHostKeyFingerprint &&
        options.expectedHostKeyFingerprint !== fingerprint
      ) {
        hostKeyError = new Error(
          `SSH host key mismatch for ${canonical}: expected ${options.expectedHostKeyFingerprint}, got ${fingerprint}`,
        );
        return false;
      }
      if (
        !options.expectedHostKeyFingerprint &&
        existing?.hostKeyFingerprint &&
        existing.hostKeyFingerprint !== fingerprint &&
        !options.trustNewHostKey
      ) {
        hostKeyError = new Error(
          `SSH host key changed for ${canonical}! Saved: ${existing.hostKeyFingerprint}, Received: ${fingerprint}. Refusing connection.`,
        );
        return false;
      }
      return true;
    },
    () => hostKeyError,
  );

  sshClient.end();
  if (wsStream && !wsStream.destroyed) {
    wsStream.destroy();
  }

  saveHostProfile(
    {
      host: canonical,
      username: options.username,
      hostKeyFingerprint: observedFingerprint,
      ...(options.identityPath ? { identityPath: path.resolve(options.identityPath) } : {}),
      ...(options.password ? { password: options.password } : {}),
      updatedAt: new Date().toISOString(),
    },
    configPath,
  );

  return {
    host: canonical,
    username: options.username,
    hostKeyFingerprint: observedFingerprint,
    configPath,
  };
}

export interface RemoteAgentsProbeOptions {
  host: string;
  username?: string;
  password?: string;
  identityPath?: string;
  privateKey?: string | Buffer;
  configPath?: string;
  expectedHostKeyFingerprint?: string;
  acceptTofu?: boolean;
  trustNewHostKey?: boolean;
}

export interface RemoteAgentsProbeResult {
  host: string;
  username: string;
  hostKeyFingerprint: string;
  agents: EffectiveAgentDto[];
}

/**
 * Connects over SSH to a remote `agent-remote` gateway and executes the
 * built-in `"acp-agents"` probe command to retrieve the user's effective agents.
 */
export async function fetchRemoteAgents(
  options: RemoteAgentsProbeOptions,
): Promise<RemoteAgentsProbeResult> {
  const configPath = resolveClientConfigPath(options.configPath);
  const { canonical } = parseHostPort(options.host);
  const saved = getSavedHostProfile(canonical, configPath);

  const resolvedAuth: SshAuthOptions = {
    ...options,
    host: canonical,
    username: options.username || saved?.username || "",
    password:
      options.password ??
      process.env.AGENT_REMOTE_PASSWORD ??
      (!options.identityPath && !options.privateKey ? saved?.password : undefined),
    identityPath: saved?.bridgeKey ? undefined : (options.identityPath ?? saved?.identityPath),
    bridgeKey: saved?.bridgeKey,
  };

  if (!resolvedAuth.username) {
    throw new Error(
      "Missing SSH username (provide --user or run `agent-remote login` first).",
    );
  }

  const sshClient = new Ssh2Client();
  let observedFingerprint = "";
  let hostKeyError: Error | null = null;
  let wsStream: WsClientDuplex | null = null;

  try {
    wsStream = await connectSshClient(
      sshClient,
      resolvedAuth,
      (fingerprint) => {
        observedFingerprint = fingerprint;
        if (options.expectedHostKeyFingerprint) {
          if (options.expectedHostKeyFingerprint !== fingerprint) {
            hostKeyError = new Error(
              `SSH host key mismatch for ${canonical}! Expected ${options.expectedHostKeyFingerprint}, got ${fingerprint}.`,
            );
            return false;
          }
          return true;
        }
        if (
          saved?.hostKeyFingerprint &&
          saved.hostKeyFingerprint !== fingerprint &&
          !options.trustNewHostKey
        ) {
          hostKeyError = new Error(
            `SSH host key mismatch for ${canonical}! Expected ${saved.hostKeyFingerprint}, got ${fingerprint}.`,
          );
          return false;
        }
        if (!saved?.hostKeyFingerprint && !options.acceptTofu && !options.trustNewHostKey) {
          hostKeyError = new Error(
            `Unknown SSH host key for ${canonical} (${fingerprint}). Pass --accept-tofu, --fingerprint ${fingerprint}, or run \`agent-remote login\` first.`,
          );
          return false;
        }
        return true;
      },
      () => hostKeyError,
    );

    if (!saved && observedFingerprint && (options.acceptTofu || options.expectedHostKeyFingerprint)) {
      try {
        saveHostProfile(
          {
            host: canonical,
            username: resolvedAuth.username,
            ...(resolvedAuth.bridgeKey ? { bridgeKey: resolvedAuth.bridgeKey } : {}),
            hostKeyFingerprint: observedFingerprint,
            ...(resolvedAuth.identityPath ? { identityPath: resolvedAuth.identityPath } : {}),
            updatedAt: new Date().toISOString(),
          },
          configPath,
        );
      } catch {
        // Best-effort TOFU persistence
      }
    }

    const { stdout, stderr, exitCode } = await new Promise<{
      stdout: string;
      stderr: string;
      exitCode: number | null;
    }>((resolve, reject) => {
      sshClient.exec(ACP_AGENTS_EXEC_COMMAND_NAME, (err, stream) => {
        if (err) {
          reject(err);
          return;
        }
        const outChunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        let code: number | null = null;

        stream.on("data", (chunk: Buffer) => outChunks.push(chunk));
        stream.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
        stream.once("exit", (exitStatus: number | null) => {
          code = exitStatus;
        });
        stream.once("close", () => {
          resolve({
            stdout: Buffer.concat(outChunks).toString("utf8"),
            stderr: Buffer.concat(errChunks).toString("utf8"),
            exitCode: code,
          });
        });
        stream.once("error", reject);
      });
    });

    if (exitCode !== 0 && exitCode !== null) {
      throw new Error(
        stderr.trim() || `Remote acp-agents command failed with exit code ${exitCode}`,
      );
    }

    let parsed: {
      username?: string;
      hostKeyFingerprint?: string;
      agents?: EffectiveAgentDto[];
    };
    try {
      parsed = JSON.parse(stdout.trim()) as typeof parsed;
    } catch {
      throw new Error(`Invalid JSON returned by remote acp-agents: ${stdout.trim()}`);
    }

    if (!Array.isArray(parsed.agents)) {
      throw new Error("Remote acp-agents response is missing agents array.");
    }

    return {
      host: canonical,
      username: parsed.username || resolvedAuth.username,
      hostKeyFingerprint: parsed.hostKeyFingerprint || observedFingerprint,
      agents: parsed.agents,
    };
  } finally {
    sshClient.end();
    sshClient.destroy();
    if (wsStream && !wsStream.destroyed) {
      wsStream.destroy();
    }
  }
}

export interface ConnectRemoteAcpOptions extends SshAuthOptions {
  agentId: string;
  placement?: AgentPlacement;
  tools?: ToolsLocation;
  cwd?: string;
  allowHome?: boolean;
}

export interface RemoteAcpSessionHandle {
  observeAcpFrame(line: string): void;
  readonly channel: ClientChannel;
  readonly sshClient: Ssh2Client;
  readonly mcpServer: ServedMcpTools | null;
  readonly hostKeyFingerprint: string;
  close(): Promise<void>;
}

/**
 * Connects to the remote `agent-remote` SSH gateway, optionally starts the local
 * Machine-as-Tool `serveWorkspaceMcp` + SSH reverse tunnel (`forwardIn`), verifies
 * TOFU host key fingerprint, and opens the `agent-remote-acp` exec channel.
 */
export async function openRemoteAcpSession(
  options: ConnectRemoteAcpOptions,
): Promise<RemoteAcpSessionHandle> {
  const configPath = resolveClientConfigPath(options.configPath);
  const { canonical } = parseHostPort(options.host);
  const saved = getSavedHostProfile(canonical, configPath);

  const placement: AgentPlacement = options.placement ?? "outside";
  const tools: ToolsLocation = options.tools ?? "client";
  const cwd = path.resolve(options.cwd ?? process.cwd());

  if (tools === "client") {
    assertSafeClientWorkspaceCwd(cwd, options.allowHome);
  }

  const resolvedAuth: SshAuthOptions = {
    ...options,
    host: canonical,
    username: options.username || saved?.username || "",
    password:
      options.password ??
      process.env.AGENT_REMOTE_PASSWORD ??
      (!options.identityPath && !options.privateKey ? saved?.password : undefined),
    identityPath: saved?.bridgeKey ? undefined : (options.identityPath ?? saved?.identityPath),
    bridgeKey: saved?.bridgeKey,
  };

  if (!resolvedAuth.username) {
    throw new Error("Missing SSH username (provide --user or run `agent-remote login` first).");
  }

  let mcpServer: ServedMcpTools | null = null;
  let router: ClientMcpBridge | undefined;
  let localMcpPort: number | undefined;
  let localMcpToken: string | undefined;
  const activeForwardSockets = new Set<net.Socket>();

  if (tools === "client") {
    mcpServer = await serveWorkspaceMcp({
      workspaceRoot: cwd,
      bashMode: "host",
    });
    localMcpPort = Number(new URL(mcpServer.server.url).port);
    const authHeader = mcpServer.server.headers?.Authorization ?? "";
    localMcpToken = authHeader.replace(/^Bearer\s+/i, "");
  }

  const sshClient = new Ssh2Client();
  let observedFingerprint = "";
  let hostKeyError: Error | null = null;
  let wsStream: WsClientDuplex | null = null;

  try {
    wsStream = await connectSshClient(
      sshClient,
      resolvedAuth,
      (fingerprint) => {
        observedFingerprint = fingerprint;
        const expected = options.expectedHostKeyFingerprint ?? saved?.hostKeyFingerprint;
        if (expected && expected !== fingerprint && !options.trustNewHostKey) {
          hostKeyError = new Error(
            `SSH host key mismatch for ${canonical}! Expected ${expected}, got ${fingerprint}.`,
          );
          return false;
        }
        return true;
      },
      () => hostKeyError,
    );

    // Save TOFU fingerprint on first connect if not yet saved.
    if (!saved && observedFingerprint) {
      try {
        saveHostProfile(
          {
            host: canonical,
            username: resolvedAuth.username,
            ...(resolvedAuth.bridgeKey ? { bridgeKey: resolvedAuth.bridgeKey } : {}),
            hostKeyFingerprint: observedFingerprint,
            ...(resolvedAuth.identityPath ? { identityPath: resolvedAuth.identityPath } : {}),
            updatedAt: new Date().toISOString(),
          },
          configPath,
        );
      } catch {
        // Best-effort TOFU persistence
      }
    }

    let remoteMcpPort: number | undefined;
    if (tools === "client" && mcpServer && localMcpPort !== undefined) {
      router = await startLocalMcpRouter(localMcpPort, localMcpToken!);
      localMcpPort = router.port;
      localMcpToken = router.token;
      sshClient.on("tcp connection", (_details, accept) => {
        const remoteStream = accept();
        const localSocket = net.connect({
          host: "127.0.0.1",
          port: localMcpPort!,
        });
        activeForwardSockets.add(localSocket);

        remoteStream.pipe(localSocket);
        localSocket.pipe(remoteStream);

        const cleanupPipe = () => {
          activeForwardSockets.delete(localSocket);
          if (!localSocket.destroyed) localSocket.destroy();
          if (!remoteStream.destroyed) remoteStream.destroy();
        };
        localSocket.once("error", cleanupPipe);
        localSocket.once("close", cleanupPipe);
        remoteStream.once("error", cleanupPipe);
        remoteStream.once("close", cleanupPipe);
      });

      remoteMcpPort = await new Promise<number>((resolve, reject) => {
        sshClient.forwardIn("127.0.0.1", 0, (err, port) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(port);
        });
      });
    }

    const execCmd = formatAcpExecCommand({
      agentId: options.agentId,
      placement,
      tools,
      ...(remoteMcpPort !== undefined ? { mcpPort: remoteMcpPort } : {}),
      ...(localMcpToken ? { mcpToken: localMcpToken } : {}),
      cwd,
    });

    const channel = await new Promise<ClientChannel>((resolve, reject) => {
      sshClient.exec(execCmd, (err, stream) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stream);
      });
    });

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      for (const sock of activeForwardSockets) {
        sock.destroy();
      }
      activeForwardSockets.clear();
      try {
        if (!channel.destroyed) {
          channel.end();
          channel.destroy();
        }
      } catch {
        // Ignore
      }
      try {
        sshClient.end();
        sshClient.destroy();
      } catch {
        // Ignore
      }
      if (wsStream && !wsStream.destroyed) {
        wsStream.destroy();
      }
      await router?.close();
      if (mcpServer) {
        await mcpServer.close().catch(() => {});
      }
    };

    return {
      channel,
      observeAcpFrame(line) {
        if (!router || !line.includes("mcpServers")) return;
        let frame;
        try { frame = JSON.parse(line); } catch { return; }
        if (!["session/new", "session/load", "session/fork"].includes(frame?.method)) return;
        for (const target of dshRoutes(frame.params?.mcpServers)) {
          router.dshRoutes.set(target.route, target);
        }
      },
      sshClient,
      mcpServer,
      hostKeyFingerprint: observedFingerprint,
      close,
    };
  } catch (err) {
    for (const sock of activeForwardSockets) {
      sock.destroy();
    }
    sshClient.end();
    sshClient.destroy();
    if (wsStream && !wsStream.destroyed) {
      wsStream.destroy();
    }
    await router?.close();
    if (mcpServer) {
      await mcpServer.close().catch(() => {});
    }
    throw err;
  }
}

/**
 * Ultra-thin stdio passthrough: pipes `process.stdin ⇄ sshChannel ⇄ process.stdout`
 * with zero stdout pollution (all logs/errors go strictly to `process.stderr`).
 */
export async function runConnectStdio(options: ConnectRemoteAcpOptions): Promise<number> {
  const session = await openRemoteAcpSession(options);

  let exitCode = 0;

  const done = new Promise<number>((resolve) => {
    session.channel.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
    });

    session.channel.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
    });

    // Register only leases seen on local ACP stdin, never from SSH traffic.
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (session.channel.destroyed) return;
      session.observeAcpFrame(line);
      session.channel.write(line + "\n");
    });
    lines.once("close", () => {
      if (!session.channel.destroyed) session.channel.end();
    });

    const finish = (code: number) => {
      lines.close();
      resolve(code);
    };

    session.channel.once("exit", (code: number | null) => {
      exitCode = typeof code === "number" ? code : 0;
    });

    session.channel.once("close", () => {
      finish(exitCode);
    });

    session.sshClient.once("error", (err) => {
      process.stderr.write(`[agent-remote] SSH connection error: ${err.message}\n`);
      finish(1);
    });
  });

  const onSignal = () => {
    void session.close().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const code = await done;
    return code;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await session.close();
  }
}
