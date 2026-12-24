import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { ExecutionResult } from "@microsoft/mxc-sdk/v1";
import { buildSandboxProxyEnv } from "../proxy/index.ts";
import { buildSelfCliInvocation } from "../runtime/self-cli.ts";
import {
  resolveSafeReadonlyExecutablePaths,
  runInSandbox,
  spawnInSandbox,
  type SpawnedSandboxProcess,
} from "../sandbox/index.ts";
import type { SandboxExecConfig } from "./sandbox-exec-runner.ts";

export interface HostUnixRelay {
  readonly socketPath: string;
  close(): Promise<void>;
}

/**
 * Starts a host-side Unix domain socket server at `socketPath` that forwards
 * each incoming connection to `targetHost:targetPort`. Used to bridge ONLY
 * explicitly authorized host endpoints (StaticApiKeyProxy and session MCP
 * bridge) into an MXC `bubblewrap` (`networkMode: "none"`) sandbox via
 * `sessionTempDir`, with zero LAN or host loopback exposure.
 */
export async function startHostUnixRelay(options: {
  socketPath: string;
  targetHost?: string;
  targetPort: number;
}): Promise<HostUnixRelay> {
  const targetHost = options.targetHost ?? "127.0.0.1";
  const sockets = new Set<net.Socket>();

  try {
    fs.unlinkSync(options.socketPath);
  } catch {
    // Ignore if socket does not exist yet
  }

  const server = net.createServer((clientSocket) => {
    sockets.add(clientSocket);
    const upstreamSocket = net.connect({
      host: targetHost,
      port: options.targetPort,
    });
    sockets.add(upstreamSocket);

    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);

    const cleanup = () => {
      sockets.delete(clientSocket);
      sockets.delete(upstreamSocket);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };

    clientSocket.once("error", cleanup);
    clientSocket.once("close", cleanup);
    upstreamSocket.once("error", cleanup);
    upstreamSocket.once("close", cleanup);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      server.off("error", reject);
      try {
        fs.chmodSync(options.socketPath, 0o600);
      } catch {
        // Best-effort permission tightening
      }
      resolve();
    });
  });

  return {
    socketPath: options.socketPath,
    async close() {
      for (const sock of sockets) {
        sock.destroy();
      }
      sockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      try {
        fs.unlinkSync(options.socketPath);
      } catch {
        // Ignore if already removed
      }
    },
  };
}

export interface InsideSandboxRelayBridgeSpec {
  /** Unix socket path inside `sessionTempDir` pointing to the host StaticApiKeyProxy. */
  proxySocketPath: string;
  /** Short-lived `ar_sess_*` token for the StaticApiKeyProxy. */
  proxySessionToken: string;
  /** Agent ID for `buildSandboxProxyEnv`. */
  agentId: string;
  /** Provider name for `buildSandboxProxyEnv`. */
  provider: string;
  /** Optional Unix socket path inside `sessionTempDir` pointing to the host MCP bridge. */
  mcpSocketPath?: string;
  /**
   * Loopback port to bind inside the isolated sandbox network namespace for `mcpRelay`.
   * Must match the host MCP bridge port in OAR's `mcpServers` URL so real CLIs
   * connecting to `http://127.0.0.1:<mcpPort>/mcp` hit the relay 1:1.
   */
  mcpPort?: number;
  /** Optional MCP path (default `/mcp`). */
  mcpPath?: string;
  /** Optional MCP bearer token. */
  mcpToken?: string;
}

/**
 * Writes a tiny self-contained Bun/Node relay script into `sessionTempDir` that:
 * 1. Starts loopback `127.0.0.1` TCP-to-UDS relays inside the sandbox's private
 *    network namespace for the StaticApiKeyProxy (`127.0.0.1:0`) and optional MCP
 *    bridge (bound to `spec.mcpPort ?? 0` so OAR's `mcpServers` URL matches 1:1).
 * 2. Computes `buildSandboxProxyEnv`-equivalent env vars pointing at the local
 *    in-sandbox proxy relay (`http://127.0.0.1:<relayPort>/api/proxy/<ar_sess_...>`),
 *    NEVER exposing any real API key.
 * 3. Spawns the target command with those env vars and inherits stdio.
 */
export function writeSandboxRelayLauncher(params: {
  sessionTempDir: string;
  spec: InsideSandboxRelayBridgeSpec;
}): string {
  const launcherPath = path.join(params.sessionTempDir, "sandbox-relay-launcher.mjs");

  const PLACEHOLDER = "__SANDBOX_PROXY_BASE__";
  const envTemplate = buildSandboxProxyEnv({
    agentId: params.spec.agentId,
    provider: params.spec.provider,
    proxyBaseUrl: PLACEHOLDER,
    sessionToken: params.spec.proxySessionToken,
  });

  const script = `import net from "node:net";
import { spawn } from "node:child_process";

const spec = ${JSON.stringify({
    proxySocketPath: params.spec.proxySocketPath,
    mcpSocketPath: params.spec.mcpSocketPath ?? null,
    mcpPort: params.spec.mcpPort ?? 0,
    mcpPath: params.spec.mcpPath ?? "/mcp",
    mcpToken: params.spec.mcpToken ?? null,
    envTemplate,
    placeholder: PLACEHOLDER,
  })};

function startTcpToUnixRelay(socketPath, listenPort = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((client) => {
      const upstream = net.connect(socketPath);
      client.pipe(upstream);
      upstream.pipe(client);
      const closeBoth = () => {
        if (!client.destroyed) client.destroy();
        if (!upstream.destroyed) upstream.destroy();
      };
      client.once("error", closeBoth);
      client.once("close", closeBoth);
      upstream.once("error", closeBoth);
      upstream.once("close", closeBoth);
    });
    server.once("error", reject);
    server.listen(listenPort, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

const targetArgs = process.argv.slice(2);
if (targetArgs.length === 0) {
  process.stderr.write("sandbox-relay-launcher: missing target command\\n");
  process.exit(2);
}

const proxyRelay = await startTcpToUnixRelay(spec.proxySocketPath, 0);
const proxyBaseUrl = \`http://127.0.0.1:\${proxyRelay.port}\`;
const childEnv = { ...process.env };
for (const [k, v] of Object.entries(spec.envTemplate)) {
  childEnv[k] = v.replaceAll(spec.placeholder, proxyBaseUrl);
}

let mcpRelay = null;
if (spec.mcpSocketPath) {
  mcpRelay = await startTcpToUnixRelay(spec.mcpSocketPath, spec.mcpPort);
  childEnv.AGENT_REMOTE_MCP_URL = \`http://127.0.0.1:\${mcpRelay.port}\${spec.mcpPath}\`;
  if (spec.mcpToken) {
    childEnv.AGENT_REMOTE_MCP_TOKEN = spec.mcpToken;
  }
}

const child = spawn(targetArgs[0], targetArgs.slice(1), {
  stdio: "inherit",
  env: childEnv,
});

const forwardSignal = (sig) => {
  try {
    child.kill(sig);
  } catch {
    // Ignore
  }
};
process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));

child.once("error", (err) => {
  process.stderr.write(\`sandbox-relay-launcher error: \${err.message}\\n\`);
  proxyRelay.server.close();
  mcpRelay?.server.close();
  process.exit(1);
});

child.once("exit", (code, signal) => {
  proxyRelay.server.close();
  mcpRelay?.server.close();
  if (signal) {
    process.exit(128);
  }
  process.exit(code ?? 0);
});
`;

  fs.writeFileSync(launcherPath, script, { mode: 0o700 });
  return launcherPath;
}

function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/**
 * Spawns a command inside an MXC (`networkMode: "none"`) sandbox
 * wired with UDS relays for `StaticApiKeyProxy` (and optional MCP bridge).
 */
export async function spawnCommandInsideSandboxWithRelays(options: {
  workspaceRoot: string;
  sessionTempDir: string;
  spec: InsideSandboxRelayBridgeSpec;
  targetArgv: readonly string[];
  extraEnv?: Record<string, string>;
  extraReadonlyPaths?: readonly string[];
  extraDeniedPaths?: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<SpawnedSandboxProcess> {
  const launcherPath = writeSandboxRelayLauncher({
    sessionTempDir: options.sessionTempDir,
    spec: options.spec,
  });

  const runtimeBin = process.execPath;
  const fullArgv = [runtimeBin, launcherPath, ...options.targetArgv];
  const command = fullArgv.map(shellQuote).join(" ");

  const extraReadonlyPaths = new Set<string>([
    ...resolveSafeReadonlyExecutablePaths(runtimeBin),
    ...(options.extraReadonlyPaths ?? []),
  ]);
  for (const arg of options.targetArgv) {
    for (const roPath of resolveSafeReadonlyExecutablePaths(arg)) {
      extraReadonlyPaths.add(roPath);
    }
  }

  return spawnInSandbox({
    command,
    workspaceRoot: options.workspaceRoot,
    workingDirectory: options.workspaceRoot,
    sessionTempDir: options.sessionTempDir,
    networkMode: "none",
    extraEnv: { BUN_BE_BUN: "1", ...options.extraEnv },
    extraReadonlyPaths: Array.from(extraReadonlyPaths),
    extraDeniedPaths: options.extraDeniedPaths,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
}

/**
 * Runs a command to completion inside an MXC (`networkMode: "none"`)
 * sandbox wired with UDS relays for `StaticApiKeyProxy` (and optional MCP bridge),
 * capturing stdout/stderr/exitCode via `runInSandbox`.
 */
export async function runCommandInsideSandboxWithRelays(options: {
  workspaceRoot: string;
  sessionTempDir: string;
  spec: InsideSandboxRelayBridgeSpec;
  targetArgv: readonly string[];
  extraEnv?: Record<string, string>;
  extraReadonlyPaths?: readonly string[];
  extraDeniedPaths?: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ExecutionResult> {
  const launcherPath = writeSandboxRelayLauncher({
    sessionTempDir: options.sessionTempDir,
    spec: options.spec,
  });

  const runtimeBin = process.execPath;
  const fullArgv = [runtimeBin, launcherPath, ...options.targetArgv];
  const command = fullArgv.map(shellQuote).join(" ");

  const extraReadonlyPaths = new Set<string>([
    ...resolveSafeReadonlyExecutablePaths(runtimeBin),
    ...(options.extraReadonlyPaths ?? []),
  ]);
  for (const arg of options.targetArgv) {
    for (const roPath of resolveSafeReadonlyExecutablePaths(arg)) {
      extraReadonlyPaths.add(roPath);
    }
  }

  return runInSandbox({
    command,
    workspaceRoot: options.workspaceRoot,
    workingDirectory: options.workspaceRoot,
    sessionTempDir: options.sessionTempDir,
    networkMode: "none",
    extraEnv: { BUN_BE_BUN: "1", ...options.extraEnv },
    extraReadonlyPaths: Array.from(extraReadonlyPaths),
    extraDeniedPaths: options.extraDeniedPaths,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
}

/**
 * Generates an executable wrapper script inside `sessionTempDir` for an
 * `ExecutableInstallation` runtime when `placement === "inside"`.
 *
 * Delegates 100% to `@microsoft/mxc-sdk/v1` (`spawnWithExtendedOptions(..., { stdio: "inherit" })`)
 * via `agent-remote`'s hidden `__sandbox-exec` subcommand — preserving full
 * `buildSandboxFilesystemPolicy` (`deniedPaths` including `~/.ssh`, `~/.aws`,
 * `~/.gnupg`, `~/.config`, and `extraDeniedPaths` such as the server DB dir)
 * across platforms with zero hand-rolled `bwrap` invocations.
 */
export function createSandboxedExecutableWrapper(options: {
  sessionTempDir: string;
  workspaceRoot: string;
  realCommand: string;
  spec: InsideSandboxRelayBridgeSpec;
  extraReadonlyPaths?: readonly string[];
  extraDeniedPaths?: readonly string[];
}): string {
  const launcherPath = writeSandboxRelayLauncher({
    sessionTempDir: options.sessionTempDir,
    spec: options.spec,
  });

  const configPath = path.join(options.sessionTempDir, "sandbox-exec-config.json");
  const config: SandboxExecConfig = {
    workspaceRoot: path.resolve(options.workspaceRoot),
    workingDirectory: path.resolve(options.workspaceRoot),
    sessionTempDir: path.resolve(options.sessionTempDir),
    networkMode: "none",
    launcherPath,
    realCommand: options.realCommand,
    ...(options.extraReadonlyPaths && options.extraReadonlyPaths.length > 0
      ? { extraReadonlyPaths: [...options.extraReadonlyPaths] }
      : {}),
    ...(options.extraDeniedPaths && options.extraDeniedPaths.length > 0
      ? { extraDeniedPaths: [...options.extraDeniedPaths] }
      : {}),
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });

  const selfInvocation = buildSelfCliInvocation("__sandbox-exec", [
    "--config",
    configPath,
    "--",
  ]);
  const wrapperPath = path.join(options.sessionTempDir, "sandboxed-agent-wrapper.sh");
  const execLine = [selfInvocation.command, ...selfInvocation.args]
    .map(shellQuote)
    .join(" ");

  const script = `#!/bin/sh
set -e
exec ${execLine} "$@"
`;

  fs.writeFileSync(wrapperPath, script, { mode: 0o700 });
  return wrapperPath;
}
