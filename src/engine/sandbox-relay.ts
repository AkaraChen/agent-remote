import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { buildSandboxProxyEnv } from "../proxy/index.ts";
import {
  runInSandbox,
  spawnInSandbox,
  type SpawnedSandboxProcess,
} from "../sandbox/index.ts";
import type { ExecutionResult } from "@microsoft/mxc-sdk/v1";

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
  /** Optional MCP path (default `/mcp`). */
  mcpPath?: string;
  /** Optional MCP bearer token. */
  mcpToken?: string;
}

/**
 * Writes a tiny self-contained Bun/Node relay script into `sessionTempDir` that:
 * 1. Starts loopback `127.0.0.1:0` TCP-to-UDS relays inside the sandbox's private
 *    network namespace for the StaticApiKeyProxy (and optional MCP bridge).
 * 2. Computes `buildSandboxProxyEnv`-equivalent env vars pointing at the local
 *    in-sandbox relay (`http://127.0.0.1:<relayPort>/api/proxy/<ar_sess_...>`),
 *    NEVER exposing any real API key.
 * 3. Spawns the target command with those env vars and inherits stdio.
 */
export function writeSandboxRelayLauncher(params: {
  sessionTempDir: string;
  spec: InsideSandboxRelayBridgeSpec;
}): string {
  const launcherPath = path.join(params.sessionTempDir, "sandbox-relay-launcher.mjs");

  // Compute the template env keys using buildSandboxProxyEnv with a placeholder base URL.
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
    mcpPath: params.spec.mcpPath ?? "/mcp",
    mcpToken: params.spec.mcpToken ?? null,
    envTemplate,
    placeholder: PLACEHOLDER,
  })};

function startTcpToUnixRelay(socketPath) {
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
    server.listen(0, "127.0.0.1", () => {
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

const proxyRelay = await startTcpToUnixRelay(spec.proxySocketPath);
const proxyBaseUrl = \`http://127.0.0.1:\${proxyRelay.port}\`;
const childEnv = { ...process.env };
for (const [k, v] of Object.entries(spec.envTemplate)) {
  childEnv[k] = v.replaceAll(spec.placeholder, proxyBaseUrl);
}

let mcpRelay = null;
if (spec.mcpSocketPath) {
  mcpRelay = await startTcpToUnixRelay(spec.mcpSocketPath);
  childEnv.AGENT_REMOTE_MCP_URL = \`http://127.0.0.1:\${mcpRelay.port}\${spec.mcpPath}\`;
  if (spec.mcpToken) {
    childEnv.AGENT_REMOTE_MCP_TOKEN = spec.mcpToken;
  }
}

const child = spawn(targetArgs[0], targetArgs.slice(1), {
  stdio: "inherit",
  env: childEnv,
});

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
 * Spawns a command inside an MXC `bubblewrap` (`networkMode: "none"`) sandbox
 * wired with UDS relays for `StaticApiKeyProxy` (and optional MCP bridge).
 */
export async function spawnCommandInsideSandboxWithRelays(options: {
  workspaceRoot: string;
  sessionTempDir: string;
  spec: InsideSandboxRelayBridgeSpec;
  targetArgv: readonly string[];
  extraEnv?: Record<string, string>;
  extraReadonlyPaths?: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<SpawnedSandboxProcess> {
  const launcherPath = writeSandboxRelayLauncher({
    sessionTempDir: options.sessionTempDir,
    spec: options.spec,
  });

  const runtimeBin = process.execPath;
  const runtimeDir = path.dirname(runtimeBin);
  const fullArgv = [runtimeBin, launcherPath, ...options.targetArgv];
  const command = fullArgv.map(shellQuote).join(" ");

  const extraReadonlyPaths = new Set<string>([
    runtimeDir,
    ...(options.extraReadonlyPaths ?? []),
  ]);
  for (const arg of options.targetArgv) {
    if (path.isAbsolute(arg) && fs.existsSync(arg)) {
      extraReadonlyPaths.add(path.dirname(arg));
    }
  }

  return spawnInSandbox({
    command,
    workspaceRoot: options.workspaceRoot,
    workingDirectory: options.workspaceRoot,
    sessionTempDir: options.sessionTempDir,
    networkMode: "none",
    extraEnv: options.extraEnv,
    extraReadonlyPaths: Array.from(extraReadonlyPaths),
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
}

/**
 * Runs a command to completion inside an MXC `bubblewrap` (`networkMode: "none"`)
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
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ExecutionResult> {
  const launcherPath = writeSandboxRelayLauncher({
    sessionTempDir: options.sessionTempDir,
    spec: options.spec,
  });

  const runtimeBin = process.execPath;
  const runtimeDir = path.dirname(runtimeBin);
  const fullArgv = [runtimeBin, launcherPath, ...options.targetArgv];
  const command = fullArgv.map(shellQuote).join(" ");

  const extraReadonlyPaths = new Set<string>([
    runtimeDir,
    ...(options.extraReadonlyPaths ?? []),
  ]);
  for (const arg of options.targetArgv) {
    if (path.isAbsolute(arg) && fs.existsSync(arg)) {
      extraReadonlyPaths.add(path.dirname(arg));
    }
  }

  return runInSandbox({
    command,
    workspaceRoot: options.workspaceRoot,
    workingDirectory: options.workspaceRoot,
    sessionTempDir: options.sessionTempDir,
    networkMode: "none",
    extraEnv: options.extraEnv,
    extraReadonlyPaths: Array.from(extraReadonlyPaths),
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
}

/**
 * Generates an executable wrapper script inside `sessionTempDir` for an
 * `ExecutableInstallation` runtime when `placement === "inside"`.
 * When OAR spawns this wrapper script, the wrapper launches the real target
 * binary inside MXC `bubblewrap` (`networkMode: "none"`) via `sandbox-relay-launcher.mjs`.
 */
export function createSandboxedExecutableWrapper(options: {
  sessionTempDir: string;
  workspaceRoot: string;
  realCommand: string;
  spec: InsideSandboxRelayBridgeSpec;
}): string {
  const launcherPath = writeSandboxRelayLauncher({
    sessionTempDir: options.sessionTempDir,
    spec: options.spec,
  });
  const wrapperPath = path.join(options.sessionTempDir, "sandboxed-agent-wrapper.sh");
  const bwrapPath = Bun.which("bwrap") ?? "bwrap";
  const runtimeBin = process.execPath;

  const roBinds = [
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/etc/ssl",
    "/etc/ca-certificates",
    "/etc/alternatives",
    "/etc/ld.so.cache",
    "/etc/ld.so.conf",
    "/etc/ld.so.conf.d",
    path.dirname(runtimeBin),
    path.dirname(options.realCommand),
  ].filter((p) => fs.existsSync(p));

  const uniqueRoBinds = Array.from(new Set(roBinds.map((p) => path.resolve(p))));
  const roBindFlags = uniqueRoBinds
    .map((p) => `--ro-bind ${shellQuote(p)} ${shellQuote(p)}`)
    .join(" ");

  const script = `#!/bin/sh
set -e
exec ${shellQuote(bwrapPath)} \\
  --unshare-net \\
  --die-with-parent \\
  --proc /proc \\
  --dev /dev \\
  --tmpfs /tmp \\
  ${roBindFlags} \\
  --bind ${shellQuote(path.resolve(options.workspaceRoot))} ${shellQuote(path.resolve(options.workspaceRoot))} \\
  --bind ${shellQuote(path.resolve(options.sessionTempDir))} ${shellQuote(path.resolve(options.sessionTempDir))} \\
  --chdir ${shellQuote(path.resolve(options.workspaceRoot))} \\
  --clearenv \\
  --setenv PATH ${shellQuote(process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin")} \\
  --setenv HOME ${shellQuote(path.resolve(options.sessionTempDir))} \\
  --setenv TMPDIR ${shellQuote(path.resolve(options.sessionTempDir))} \\
  -- \\
  ${shellQuote(runtimeBin)} ${shellQuote(launcherPath)} ${shellQuote(options.realCommand)} "$@"
`;

  fs.writeFileSync(wrapperPath, script, { mode: 0o700 });
  return wrapperPath;
}
