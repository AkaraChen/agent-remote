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

    const webPort = parsePort(args["web-port"], "--web-port");
    const sshPort = parsePort(args["ssh-port"], "--ssh-port");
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

    let webServer: ReturnType<typeof Bun.serve> | undefined;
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

    webServer = Bun.serve({
      hostname: webHost,
      port: webPort,
      fetch(req, server) {
        return webApp.fetch(req, server);
      },
    });

    const resolvedDb = args.db !== ":memory:" ? path.resolve(args.db) : undefined;
    const dbDeniedPaths = resolvedDb
      ? [resolvedDb, `${resolvedDb}-wal`, `${resolvedDb}-shm`, `${resolvedDb}-journal`]
      : undefined;
    const { startSshGatewayServer } = await import("../ssh/index.ts");
    const sshServer = await startSshGatewayServer({
      db: dbCtx.db,
      host: sshHost,
      port: sshPort,
      dataDir,
      extraDeniedPaths: dbDeniedPaths,
      proxyServerPort: proxyServer.port,
    });

    console.info(
      `[agent-remote] Control plane listening on http://${webServer.hostname}:${webServer.port} (db: ${args.db})`,
    );
    console.info(
      `[agent-remote] SSH ACP gateway listening on ${sshServer.host}:${sshServer.port} (fingerprint: ${sshServer.hostKeyFingerprint})`,
    );

    const shutdown = () => {
      void (async () => {
        await sshServer.close().catch(() => {});
        webServer.stop();
        proxyServer.stop();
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
    identity: {
      type: "string",
      description: "Path to SSH private key file",
    },
    "trust-new-host-key": {
      type: "boolean",
      description: "Accept and overwrite a changed server host key fingerprint",
      default: false,
    },
  },
  async run({ args }) {
    let host = args.host?.trim() ?? "";
    let username = args.user?.trim() ?? "";
    let password = args.password ?? process.env.AGENT_REMOTE_PASSWORD;
    const identityPath = args.identity?.trim() || undefined;

    const isInteractive = Boolean(process.stdin.isTTY && process.stderr.isTTY);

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
        "Usage: agent-remote login --host <host:port> --user <username> [--password <pw> | --identity <keyPath>]\n",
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
        trustNewHostKey: args["trust-new-host-key"],
      });
      process.stderr.write(
        `[agent-remote] Logged in as ${result.username}@${result.host} (fingerprint: ${result.hostKeyFingerprint})\n`,
      );
      process.stderr.write(`[agent-remote] Saved credentials to ${result.configPath}\n`);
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
    probe: probeCommand,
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
  if (internalCmd === "__sandbox-exec") {
    ensureNativeAssetsExtracted();
    await ensureKoffiAddonExtracted();
    const { runHiddenSandboxExec } = await import("../engine/sandbox-exec-runner.ts");
    const exitCode = await runHiddenSandboxExec(process.argv.slice(3));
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
