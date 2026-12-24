import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { ServedMcpTools } from "@botiverse/oar/mcp";
import { Client as Ssh2Client, type ClientChannel, type ConnectConfig } from "ssh2";
import type { AgentPlacement } from "../contracts/index.ts";
import { computeSshKeyFingerprintFromBlob } from "../db/settings.ts";
import { formatAcpExecCommand, type ToolsLocation } from "../engine/command.ts";
import { serveWorkspaceMcp } from "../tools/index.ts";
import {
  getSavedHostProfile,
  parseHostPort,
  resolveClientConfigPath,
  saveHostProfile,
} from "./config.ts";

export interface SshAuthOptions {
  host: string;
  username: string;
  password?: string;
  identityPath?: string;
  privateKey?: string | Buffer;
  configPath?: string;
  expectedHostKeyFingerprint?: string;
  trustNewHostKey?: boolean;
}

export interface LoginResult {
  host: string;
  username: string;
  hostKeyFingerprint: string;
  configPath: string;
}

function buildSshConnectConfig(
  options: SshAuthOptions,
  onHostKey: (fingerprint: string) => boolean,
): ConnectConfig {
  const { host, port } = parseHostPort(options.host);
  const config: ConnectConfig = {
    host,
    port,
    username: options.username,
    hostVerifier: (key: Buffer) => {
      const fingerprint = computeSshKeyFingerprintFromBlob(key);
      return onHostKey(fingerprint);
    },
    readyTimeout: 15_000,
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
  const connectConfig = buildSshConnectConfig(options, (fingerprint) => {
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
  });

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
      reject(hostKeyError ?? err);
    });
    sshClient.connect(connectConfig);
  });

  sshClient.end();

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

export interface ConnectRemoteAcpOptions extends SshAuthOptions {
  agentId: string;
  placement?: AgentPlacement;
  tools?: ToolsLocation;
  cwd?: string;
  allowHome?: boolean;
}

function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function assertSafeClientWorkspaceCwd(cwd: string, allowHome?: boolean): void {
  if (allowHome) return;
  const realCwd = safeRealpath(cwd);
  const fsRoot = path.parse(realCwd).root;
  const homeCandidates = new Set<string>();
  const envHome = process.env.HOME?.trim();
  if (envHome) homeCandidates.add(safeRealpath(envHome));
  const osHome = os.homedir();
  if (osHome) homeCandidates.add(safeRealpath(osHome));

  if (realCwd === fsRoot || homeCandidates.has(realCwd)) {
    throw new Error(
      `Refusing to start client workspace tools in "${realCwd}" ($HOME or filesystem root). Switch into a project directory, pass --cwd <dir>, or pass --allow-home to override.`,
    );
  }
}

export interface RemoteAcpSessionHandle {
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
    identityPath: options.identityPath ?? saved?.identityPath,
  };

  if (!resolvedAuth.username) {
    throw new Error("Missing SSH username (provide --user or run `agent-remote login` first).");
  }

  let mcpServer: ServedMcpTools | null = null;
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

  const connectConfig = buildSshConnectConfig(resolvedAuth, (fingerprint) => {
    observedFingerprint = fingerprint;
    const expected = options.expectedHostKeyFingerprint ?? saved?.hostKeyFingerprint;
    if (expected && expected !== fingerprint && !options.trustNewHostKey) {
      hostKeyError = new Error(
        `SSH host key mismatch for ${canonical}! Expected ${expected}, got ${fingerprint}.`,
      );
      return false;
    }
    return true;
  });

  try {
    await new Promise<void>((resolve, reject) => {
      sshClient.once("ready", () => {
        sshClient.removeAllListeners("error");
        resolve();
      });
      sshClient.once("error", (err) => {
        sshClient.removeAllListeners("ready");
        reject(hostKeyError ?? err);
      });
      sshClient.connect(connectConfig);
    });

    // Save TOFU fingerprint on first connect if not yet saved.
    if (!saved && observedFingerprint) {
      try {
        saveHostProfile(
          {
            host: canonical,
            username: resolvedAuth.username,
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
      if (mcpServer) {
        await mcpServer.close().catch(() => {});
      }
    };

    return {
      channel,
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

    const onStdinData = (chunk: Buffer) => {
      if (!session.channel.destroyed) {
        session.channel.write(chunk);
      }
    };
    const onStdinEnd = () => {
      if (!session.channel.destroyed) {
        session.channel.end();
      }
    };

    process.stdin.on("data", onStdinData);
    process.stdin.once("end", onStdinEnd);

    const finish = (code: number) => {
      process.stdin.off("data", onStdinData);
      process.stdin.off("end", onStdinEnd);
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
