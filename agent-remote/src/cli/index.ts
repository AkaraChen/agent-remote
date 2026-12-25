#!/usr/bin/env bun
import * as fs from "node:fs";
import * as path from "node:path";
import * as clack from "@clack/prompts";
import { defineCommand, runMain } from "citty";
import {
  createAuth,
  isLoopbackIp,
  parseTrustedOriginsEnv,
} from "../auth/index.ts";
import type { ConnectRemoteAcpOptions } from "../client/index.ts";
import type { AgentPlacement } from "../contracts/index.ts";
import { ensureDefaultAdmin } from "../db/bootstrap.ts";
import { openDatabase } from "../db/index.ts";
import type { ToolsLocation } from "../engine/command.ts";
import { createStaticApiKeyProxyApp } from "../proxy/index.ts";
import {
  ensureKoffiAddonExtracted,
  ensureNativeAssetsExtracted,
} from "../runtime/native-assets.ts";
import { extractBearerToken, matchesControlToken } from "../web/middleware.ts";
import { createWebApp } from "../web/index.ts";

function parsePort(raw: string, flagName: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid ${flagName} value: "${raw}"`);
  }
  return port;
}

function parsePlacementArg(raw: string | undefined): AgentPlacement {
  const val = (raw ?? "outside").trim();
  if (val !== "outside" && val !== "inside") {
    throw new Error(`Invalid --placement value "${val}". Expected "outside" or "inside".`);
  }
  return val;
}

function parseToolsArg(raw: string | undefined): ToolsLocation {
  const val = (raw ?? "client").trim();
  if (val !== "client" && val !== "sandbox") {
    throw new Error(`Invalid --tools value "${val}". Expected "client" or "sandbox".`);
  }
  return val;
}

async function readPasswordFromStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

const serveCommand = defineCommand({
  meta: {
    name: "serve",
    description: "Start the agent-remote HTTP control plane and SSH ACP gateway",
  },
  args: {
    db: {
      type: "string",
      description: "Path to the SQLite database file",
      default: process.env.AGENT_REMOTE_DB ?? "./agent-remote.db",
    },
    "data-dir": {
      type: "string",
      description: "Directory for sandbox workspaces and runtime data",
      default: process.env.AGENT_REMOTE_DATA_DIR ?? "./data",
    },
    "web-host": {
      type: "string",
      description: "Host address for the HTTP control plane",
      default: process.env.AGENT_REMOTE_WEB_HOST ?? "127.0.0.1",
    },
    "web-port": {
      type: "string",
      description: "Port for the HTTP control plane",
      default: process.env.AGENT_REMOTE_WEB_PORT ?? "3000",
    },
    "ssh-host": {
      type: "string",
      description: "Host address for the SSH ACP gateway",
      default: process.env.AGENT_REMOTE_SSH_HOST ?? "127.0.0.1",
    },
    "ssh-port": {
      type: "string",
      description: "Port for the SSH ACP gateway",
      default: process.env.AGENT_REMOTE_SSH_PORT ?? "2222",
    },
    "trust-proxy": {
      type: "boolean",
      description: "Trust X-Forwarded-* headers from a reverse proxy",
      default:
        process.env.AGENT_REMOTE_TRUST_PROXY === "1" ||
        process.env.AGENT_REMOTE_TRUST_PROXY === "true",
    },
  },
  async run({ args }) {
    ensureNativeAssetsExtracted();
    await ensureKoffiAddonExtracted();

    const deviceKey = process.env.AGENT_REMOTE_DSH_KEY;
    delete process.env.AGENT_REMOTE_DSH_KEY;
    const webPort = parsePort(args["web-port"], "--web-port");
    const directEnabled = args["ssh-port"] !== "off";
    const sshPort = parsePort(directEnabled ? args["ssh-port"] : process.env.AGENT_REMOTE_DIRECT_PORT ?? "2222", "--ssh-port");
    const webHost = args["web-host"];
    const sshHost = args["ssh-host"];
    const trustProxy = Boolean(args["trust-proxy"]);
    const dataDir = path.resolve(args["data-dir"]);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      fs.chmodSync(dataDir, 0o700);
    }
    const baseURL = process.env.AGENT_REMOTE_BASE_URL ?? `http://${webHost}:${webPort}`;
    const trustedOrigins = parseTrustedOriginsEnv(process.env.AGENT_REMOTE_TRUSTED_ORIGINS);
    try {
      const baseOrigin = new URL(baseURL).origin;
      if (!trustedOrigins.includes(baseOrigin)) {
        trustedOrigins.push(baseOrigin);
      }
    } catch {
      // Ignore malformed baseURL
    }

    let webServer: Bun.Server<import("../ssh/ws-bridge.ts").WsSshSocketData> | undefined;
    const isLoopbackRequest = (req: Request): boolean =>
      isLoopbackIp(webServer?.requestIP(req)?.address);

    const dbCtx = openDatabase(args.db);
    const auth = createAuth({
      db: dbCtx.db,
      baseURL,
      trustedOrigins,
      trustProxy,
      isLoopbackRequest,
    });

    await ensureDefaultAdmin(dbCtx.db, auth);

    const webApp = createWebApp({
      db: dbCtx.db,
      auth,
      trustedOrigins,
      trustProxy,
      isLoopbackRequest,
      loginRateLimit: {
        trustProxy,
        resolveClientIp: (c) => {
          const srv =
            (c.env as { requestIP?: (req: Request) => { address: string } | null } | undefined) ??
            webServer;
          return srv?.requestIP?.(c.req.raw)?.address;
        },
      },
    });

    // Dedicated loopback-only internal HTTP listener for StaticApiKeyProxy (never exposed externally).
    const proxyApp = createStaticApiKeyProxyApp();
    const proxyServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: proxyApp.fetch,
    });

    const resolvedDb = args.db !== ":memory:" ? path.resolve(args.db) : undefined;
    const dbDeniedPaths = resolvedDb
      ? [resolvedDb, `${resolvedDb}-wal`, `${resolvedDb}-shm`, `${resolvedDb}-journal`]
      : undefined;
    const { createBunWsSshBridge, startSshGatewayServer } = await import("../ssh/index.ts");
    const sshServer = await startSshGatewayServer({
      deviceKey,
      directEnabled,
      db: dbCtx.db,
      host: sshHost,
      port: sshPort,
      dataDir,
      extraDeniedPaths: dbDeniedPaths,
      proxyServerPort: proxyServer.port,
    });

    if (sshServer.devicePort) {
      console.info(`DSH device listener ${sshServer.devicePort}`);
    }
    const wsBridge = createBunWsSshBridge({
      sshServer,
      trustProxy,
    });

    webServer = Bun.serve({
      hostname: webHost,
      port: webPort,
      fetch(req, server) {
        if (deviceKey && req.method === "POST" && new URL(req.url).pathname === "/internal/direct-ssh") {
          if (!isLoopbackRequest(req) || !matchesControlToken(extractBearerToken(req), process.env.AGENT_REMOTE_CONTROL_TOKEN)) {
            return new Response(null, { status: 403 });
          }
          const value = req.headers.get("X-Direct-SSH");
          if (value !== "on" && value !== "off") return new Response(null, { status: 400 });
          return sshServer.setDirectEnabled(value === "on").then(
            () => new Response(null, { status: 204 }),
            () => new Response(null, { status: 409 }),
          );
        }
        const wsRes = wsBridge.tryUpgrade(req, server);
        if (wsRes !== false) {
          return wsRes;
        }
        return webApp.fetch(req, server);
      },
      websocket: wsBridge.websocket,
    });

    console.info(
      `[agent-remote] Control plane listening on http://${webServer.hostname}:${webServer.port} (db: ${args.db})`,
    );
    console.info(
      !directEnabled ? `DSH direct SSH off (${sshServer.hostKeyFingerprint})` :
      `[agent-remote] SSH ACP gateway listening on ${sshServer.host}:${sshServer.port} (fingerprint: ${sshServer.hostKeyFingerprint})`,
    );

    // Non-blocking background model catalog warmup so DSH model-picker probes
    // hit the warm in-memory cache in <50ms without delaying HTTP/SSH readiness.
    void import("../acp/model-catalog.ts")
      .then(({ warmModelCatalogsInBackground }) =>
        warmModelCatalogsInBackground({ dataDir }),
      )
      .catch(() => {});

    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      void (async () => {
        await Promise.race([
          sshServer.close().catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
        ]);
        webServer.stop(true);
        proxyServer.stop(true);
        dbCtx.close();
        process.exit(0);
      })();
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  },
});

const loginCommand = defineCommand({
  meta: {
    name: "login",
    description: "Authenticate with a remote agent-remote SSH server and save credentials",
  },
  args: {
    host: {
      type: "string",
      description: "Remote SSH host:port (e.g. my-server:2222)",
    },
    user: {
      type: "string",
      description: "SSH username",
    },
    password: {
      type: "string",
      description: "SSH password (or set AGENT_REMOTE_PASSWORD)",
    },
    "password-stdin": {
      type: "boolean",
      description: "Read SSH password from stdin (non-interactive)",
      default: false,
    },
    identity: {
      type: "string",
      description: "Path to SSH private key file",
    },
    "accept-tofu": {
      type: "boolean",
      description: "Accept first-time server host key (TOFU) without interactive prompts",
      default: false,
    },
    fingerprint: {
      type: "string",
      description: "Expected SSH server host key fingerprint (SHA256:...)",
    },
    "trust-new-host-key": {
      type: "boolean",
      description: "Accept and overwrite a changed server host key fingerprint",
      default: false,
    },
    json: {
      type: "boolean",
      description: "Output machine-readable JSON on stdout (non-interactive)",
      default: false,
    },
  },
  async run({ args }) {
    let host = args.host?.trim() ?? "";
    let username = args.user?.trim() ?? "";
    let password = args.password ?? process.env.AGENT_REMOTE_PASSWORD;
    const identityPath = args.identity?.trim() || undefined;
    const expectedFingerprint = args.fingerprint?.trim() || undefined;
    const jsonOutput = Boolean(args.json);
    const nonInteractive = Boolean(
      jsonOutput ||
        args["accept-tofu"] ||
        expectedFingerprint ||
        args["password-stdin"],
    );

    if (args["password-stdin"]) {
      password = await readPasswordFromStdin();
    }

    const isInteractive =
      !nonInteractive && Boolean(process.stdin.isTTY && process.stderr.isTTY);

    if (isInteractive && (!host || !username || (!password && !identityPath))) {
      clack.intro("agent-remote login");
    }

    if (!host && isInteractive) {
      const res = await clack.text({
        message: "Remote SSH host (host:port):",
        placeholder: "127.0.0.1:2222",
      });
      if (clack.isCancel(res)) {
        clack.cancel("Login cancelled.");
        process.exit(1);
      }
      host = res.trim();
    }

    if (!username && isInteractive) {
      const res = await clack.text({
        message: "Username:",
      });
      if (clack.isCancel(res)) {
        clack.cancel("Login cancelled.");
        process.exit(1);
      }
      username = res.trim();
    }

    if (!password && !identityPath && isInteractive) {
      const res = await clack.password({
        message: "Password:",
      });
      if (clack.isCancel(res)) {
        clack.cancel("Login cancelled.");
        process.exit(1);
      }
      password = res;
    }

    if (!host || !username) {
      process.stderr.write(
        "Usage: agent-remote login --host <host:port> --user <username> [--password <pw> | --password-stdin | --identity <keyPath>] [--accept-tofu | --fingerprint <SHA256:...>] [--json]\n",
      );
      process.exit(1);
    }

    try {
      const { loginToRemote } = await import("../client/index.ts");
      const result = await loginToRemote({
        host,
        username,
        password,
        identityPath,
        expectedHostKeyFingerprint: expectedFingerprint,
        trustNewHostKey: args["trust-new-host-key"],
      });
      if (jsonOutput) {
        process.stdout.write(`${JSON.stringify(result)}\n`);
      } else {
        process.stderr.write(
          `[agent-remote] Logged in as ${result.username}@${result.host} (fingerprint: ${result.hostKeyFingerprint})\n`,
        );
        process.stderr.write(`[agent-remote] Saved credentials to ${result.configPath}\n`);
      }
    } catch (err) {
      process.stderr.write(
        `[agent-remote] Login failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    }
  },
});

const connectArgs = {
  host: {
    type: "string" as const,
    description: "Remote SSH host:port",
  },
  user: {
    type: "string" as const,
    description: "SSH username",
  },
  agent: {
    type: "string" as const,
    description: "Remote agent ID (e.g. claude, codex)",
  },
  placement: {
    type: "string" as const,
    description: 'Agent placement: "outside" (default) or "inside"',
    default: "outside",
  },
  tools: {
    type: "string" as const,
    description: 'Tool execution location: "client" (default) or "sandbox"',
    default: "client",
  },
  cwd: {
    type: "string" as const,
    description: "Local workspace directory (default: current working directory)",
  },
  identity: {
    type: "string" as const,
    description: "Path to SSH private key file",
  },
  password: {
    type: "string" as const,
    description: "SSH password (or set AGENT_REMOTE_PASSWORD)",
  },
  "allow-home": {
    type: "boolean" as const,
    description: "Allow starting client workspace tools in $HOME or filesystem root",
    default: false,
  },
};

async function executeConnect(args: {
  host?: string;
  user?: string;
  agent?: string;
  placement?: string;
  tools?: string;
  cwd?: string;
  identity?: string;
  password?: string;
  "allow-home"?: boolean;
}): Promise<void> {
  if (!args.host || !args.agent) {
    process.stderr.write(
      "Usage: agent-remote connect --host <host:port> --user <username> --agent <agentId> [--placement outside|inside] [--tools client|sandbox] [--cwd <dir>] [--allow-home] [--identity <keyPath>]\n",
    );
    process.exit(1);
  }

  const connectOpts: ConnectRemoteAcpOptions = {
    host: args.host,
    username: args.user ?? "",
    agentId: args.agent,
    placement: parsePlacementArg(args.placement),
    tools: parseToolsArg(args.tools),
    cwd: args.cwd,
    allowHome: Boolean(args["allow-home"]),
    identityPath: args.identity,
    password: args.password,
  };

  try {
    ensureNativeAssetsExtracted();
    await ensureKoffiAddonExtracted();
    const { runConnectStdio } = await import("../client/index.ts");
    const code = await runConnectStdio(connectOpts);
    process.exit(code);
  } catch (err) {
    process.stderr.write(
      `[agent-remote] Connect failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }
}

const connectCommand = defineCommand({
  meta: {
    name: "connect",
    description: "Connect to a remote ACP agent over SSH with Machine-as-Tool MCP",
  },
  args: connectArgs,
  async run({ args }) {
    await executeConnect(args);
  },
});

const localCommand = defineCommand({
  meta: {
    name: "local",
    description:
      "Run a local agent directly over stdio ACP v1 without SSH (supports MXC sandbox + StaticApiKeyProxy)",
  },
  args: {
    agent: {
      type: "string",
      description: "Local agent ID (e.g. claude, codex)",
    },
    placement: {
      type: "string",
      description: 'Agent placement: "outside" (default) or "inside"',
      default: "outside",
    },
    tools: {
      type: "string",
      description: 'Tool execution location: "client" (default) or "sandbox"',
      default: "client",
    },
    cwd: {
      type: "string",
      description: "Explicit workspace directory (optional; if omitted, deferred to session/new)",
    },
    "allow-home": {
      type: "boolean",
      description: "Allow binding client workspace tools to $HOME or filesystem root",
      default: false,
    },
    "data-dir": {
      type: "string",
      description: "Directory for local sandbox workspaces",
    },
  },
  async run({ args }) {
    const agentId = args.agent?.trim();
    if (!agentId) {
      process.stderr.write(
        "Usage: agent-remote local --agent <agentId> [--placement outside|inside] [--tools client|sandbox] [--cwd <dir>] [--allow-home]\n",
      );
      process.exit(1);
    }

    try {
      ensureNativeAssetsExtracted();
      await ensureKoffiAddonExtracted();
      const { runLocalAcpStdio } = await import("../acp/local.ts");
      const code = await runLocalAcpStdio({
        agentId,
        placement: parsePlacementArg(args.placement),
        tools: parseToolsArg(args.tools),
        cwd: args.cwd,
        allowHome: Boolean(args["allow-home"]),
        dataDir: args["data-dir"],
      });
      process.exit(code);
    } catch (err) {
      process.stderr.write(
        `[agent-remote] Local ACP failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    }
  },
});

const agentsCommand = defineCommand({
  meta: {
    name: "agents",
    description: "Probe locally installed agents, static API keys, and sandbox capabilities",
  },
  args: {
    json: {
      type: "boolean",
      description: "Output a single clean JSON line on stdout",
      default: false,
    },
  },
  async run({ args }) {
    ensureNativeAssetsExtracted();
    await ensureKoffiAddonExtracted();
    const [{ buildAdminAgentList, probeHostAgents }, { resolveHostStaticApiKeyForAgent }, { probeSandboxCapabilities }] =
      await Promise.all([
        import("../agents/index.ts"),
        import("../credentials/index.ts"),
        import("../sandbox/index.ts"),
      ]);

    const probed = await probeHostAgents();
    const agents = buildAdminAgentList(
      probed,
      {
        globalDisabledAgents: [],
        publicSshHost: "",
        updatedAt: new Date(),
      },
      resolveHostStaticApiKeyForAgent,
    );
    const sandbox = probeSandboxCapabilities();

    if (args.json) {
      process.stdout.write(`${JSON.stringify({ agents, sandbox })}\n`);
      return;
    }

    const installed = agents.filter((a) => a.installed);
    process.stdout.write(
      `Installed agents (${installed.length}/${agents.length}):\n`,
    );
    for (const a of installed) {
      const placements = a.agentPlacement.join(", ");
      const version = a.version ? ` v${a.version}` : "";
      process.stdout.write(`  - ${a.id} (${a.name}${version}) [${placements}]\n`);
    }
    const backendNames = sandbox.backends.map((b) => b.backend).join(", ") || "none";
    process.stdout.write(
      `Sandbox: ${sandbox.canEnforceNoneNetwork ? `available (${backendNames})` : `unavailable (${sandbox.publicOnlyUnavailableReason ?? "no backend"})`}\n`,
    );
  },
});

const remoteAgentsCommand = defineCommand({
  meta: {
    name: "remote-agents",
    description: "Probe effective agents on a remote agent-remote SSH gateway",
  },
  args: {
    host: {
      type: "string",
      description: "Remote SSH host:port",
    },
    user: {
      type: "string",
      description: "SSH username (optional if saved via `agent-remote login`)",
    },
    identity: {
      type: "string",
      description: "Path to SSH private key file",
    },
    password: {
      type: "string",
      description: "SSH password (or set AGENT_REMOTE_PASSWORD)",
    },
    "password-stdin": {
      type: "boolean",
      description: "Read SSH password from stdin",
      default: false,
    },
    "accept-tofu": {
      type: "boolean",
      description: "Accept first-time server host key (TOFU)",
      default: false,
    },
    fingerprint: {
      type: "string",
      description: "Expected SSH server host key fingerprint (SHA256:...)",
    },
    "trust-new-host-key": {
      type: "boolean",
      description: "Accept a changed server host key fingerprint",
      default: false,
    },
    json: {
      type: "boolean",
      description: "Output a single clean JSON line on stdout",
      default: false,
    },
  },
  async run({ args }) {
    const host = args.host?.trim();
    if (!host) {
      process.stderr.write(
        "Usage: agent-remote remote-agents --host <host:port> [--user <username>] [--identity <keyPath>] [--password <pw> | --password-stdin] [--accept-tofu | --fingerprint <SHA256:...>] [--json]\n",
      );
      process.exit(1);
    }

    let password = args.password ?? process.env.AGENT_REMOTE_PASSWORD;
    if (args["password-stdin"]) {
      password = await readPasswordFromStdin();
    }

    try {
      const { fetchRemoteAgents } = await import("../client/index.ts");
      const result = await fetchRemoteAgents({
        host,
        username: args.user?.trim() || undefined,
        identityPath: args.identity?.trim() || undefined,
        password,
        acceptTofu: Boolean(args["accept-tofu"]),
        expectedHostKeyFingerprint: args.fingerprint?.trim() || undefined,
        trustNewHostKey: Boolean(args["trust-new-host-key"]),
      });

      if (args.json) {
        process.stdout.write(`${JSON.stringify(result)}\n`);
        return;
      }

      process.stdout.write(
        `Remote ${result.username}@${result.host} (${result.hostKeyFingerprint}) — ${result.agents.length} agent(s):\n`,
      );
      for (const a of result.agents) {
        const placements = a.agentPlacement.join(", ");
        const version = a.version ? ` v${a.version}` : "";
        process.stdout.write(`  - ${a.id} (${a.name}${version}) [${placements}]\n`);
      }
    } catch (err) {
      process.stderr.write(
        `[agent-remote] Failed to probe remote agents: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    }
  },
});

const probeCommand = defineCommand({
  meta: {
    name: "probe",
    description: "Probe host sandbox capabilities",
  },
  async run() {
    ensureNativeAssetsExtracted();
    await ensureKoffiAddonExtracted();
    const { probeSandboxCapabilities } = await import("../sandbox/index.ts");
    const capabilities = probeSandboxCapabilities();
    console.log(JSON.stringify(capabilities, null, 2));
  },
});

const netInterfacesCommand = defineCommand({
  meta: {
    name: "net-interfaces",
    description: "Probe host network interfaces and Tailscale IPv4 addresses",
  },
  args: {
    json: {
      type: "boolean",
      description: "Output a single clean JSON line on stdout",
      default: false,
    },
  },
  async run({ args }) {
    const { probeNetworkInterfaces } = await import("../network/interfaces.ts");
    const result = await probeNetworkInterfaces();
    if (args.json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    for (const iface of result.interfaces) {
      const dnsSuffix = iface.magicDnsName ? ` [${iface.magicDnsName}]` : "";
      process.stdout.write(
        `  - [${iface.kind}] ${iface.address} (${iface.interfaceName})${dnsSuffix} — ${iface.label}\n`,
      );
    }
  },
});

export const mainCommand = defineCommand({
  meta: {
    name: "agent-remote",
    version: "0.1.0",
    description: "Remote coding agent server & client over SSH + Machine-as-Tool MCP",
  },
  args: connectArgs,
  subCommands: {
    serve: serveCommand,
    login: loginCommand,
    connect: connectCommand,
    local: localCommand,
    agents: agentsCommand,
    "remote-agents": remoteAgentsCommand,
    probe: probeCommand,
    "net-interfaces": netInterfacesCommand,
  },
  async run({ args }) {
    // 1:1 compatibility with `acpc add ... agent-remote --host ... --user ... --agent ...`
    if (args.host && args.agent) {
      await executeConnect(args);
    }
  },
});

if (import.meta.main) {
  const internalCmd = process.argv[2];
  if (internalCmd === "__dsh-device-auth") {
    process.stdout.write(`${JSON.stringify({ version: 1 })}\n`);
    process.exit(0);
  }
  if (internalCmd === "__sandbox-exec") {
    ensureNativeAssetsExtracted();
    await ensureKoffiAddonExtracted();
    const { runHiddenSandboxExec } = await import("../engine/sandbox-exec-runner.ts");
    const exitCode = await runHiddenSandboxExec(process.argv.slice(3));
    process.exit(exitCode);
  }

  if (internalCmd === "__sandbox-worker") {
    ensureNativeAssetsExtracted();
    await ensureKoffiAddonExtracted();
    const { runHiddenSandboxWorker } = await import("./sandbox-worker.ts");
    const exitCode = await runHiddenSandboxWorker(process.argv.slice(3));
    process.exit(exitCode);
  }

  if (internalCmd === "__mcp-remote") {
    const rawSubArgs = process.argv.slice(3);
    const subArgs: string[] = [];
    let tokenFilePath: string | undefined;

    for (let i = 0; i < rawSubArgs.length; i++) {
      const arg = rawSubArgs[i]!;
      if (arg === "--token-file" && i + 1 < rawSubArgs.length) {
        tokenFilePath = rawSubArgs[i + 1];
        i += 1;
        continue;
      }
      if (arg.startsWith("--token-file=")) {
        tokenFilePath = arg.slice("--token-file=".length);
        continue;
      }
      subArgs.push(arg);
    }

    if (tokenFilePath) {
      const token = fs.readFileSync(tokenFilePath, "utf8").trim();
      if (token) {
        subArgs.push("--header", `Authorization:Bearer ${token}`);
      }
    }

    if (!subArgs.includes("--no-oauth")) {
      subArgs.push("--no-oauth");
    }
    process.argv = [process.argv[0] ?? "agent-remote", "mcp-remote", ...subArgs];
    await import("mcp-remote/dist/proxy.js");
  } else {
    ensureNativeAssetsExtracted();
    await ensureKoffiAddonExtracted();
    await runMain(mainCommand);
  }
}
