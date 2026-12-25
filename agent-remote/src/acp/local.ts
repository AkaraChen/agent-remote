import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentConnection } from "@agentclientprotocol/sdk/unstable";
import type { Runtime } from "@botiverse/oar";
import type { AgentProbeFn } from "../agents/index.ts";
import type { AgentPlacement } from "../contracts/index.ts";
import type { HostApiKeyResolverFn } from "../credentials/index.ts";
import { openDatabase, user as userTable } from "../db/index.ts";
import type { ToolsLocation } from "../engine/command.ts";
import {
  createSessionProxyTokenStore,
  createStaticApiKeyProxyApp,
} from "../proxy/index.ts";
import { assertSafeClientWorkspaceCwd } from "../tools/workspace-path.ts";
import {
  serveAcpOverChannel,
  type AcpChannelTransport,
  type AuthenticatedSshUser,
} from "./gateway.ts";

export interface LocalAcpOptions {
  agentId: string;
  placement?: AgentPlacement;
  tools?: ToolsLocation;
  /** Explicit CLI `--cwd`. When omitted, `$HOME`/`/` validation is deferred to `session/new` / `session/load`. */
  cwd?: string;
  allowHome?: boolean;
  dataDir?: string;
  extraDeniedPaths?: readonly string[];
  runtimes?: readonly Runtime[];
  probeAgents?: AgentProbeFn;
  resolveHostApiKey?: HostApiKeyResolverFn;
  /** Test-only hook to allow StaticApiKeyProxy to forward to a local mock upstream. */
  allowInternalUpstreamForTests?: boolean;
  onCleanupComplete?: () => void;
}

export interface LocalAcpSessionHandle {
  readonly connection: AgentConnection;
  readonly proxyPort?: number;
  close(): Promise<void>;
}

const LOCAL_USER: AuthenticatedSshUser = {
  id: "local",
  username: "local",
  name: "Local User",
  role: "admin",
  disabledAgents: [],
};

/**
 * Starts a direct local ACP v1 server over `channel` (no SSH, no on-disk DB).
 * Reuses `serveAcpOverChannel` with an in-memory SQLite database, in-process
 * `StaticApiKeyProxy` for `--placement inside`, and in-process `serveWorkspaceMcp`.
 */
export async function startLocalAcpSession(
  options: LocalAcpOptions & { channel: AcpChannelTransport },
): Promise<LocalAcpSessionHandle> {
  const placement: AgentPlacement = options.placement ?? "outside";
  const tools: ToolsLocation = options.tools ?? "client";

  // If `--cwd` was explicitly provided on the CLI in client tools mode, fail fast
  // before entering ACP handshake. When omitted, defer to `session/new` / `session/load`
  // so `initialize`-only health probes succeed even from `$HOME` or `/`.
  if (tools === "client" && options.cwd !== undefined) {
    assertSafeClientWorkspaceCwd(options.cwd, options.allowHome);
  }

  const dataDir = path.resolve(
    options.dataDir ??
      process.env.AGENT_REMOTE_DATA_DIR ??
      path.join(os.tmpdir(), "agent-remote-local"),
  );
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(dataDir, 0o700);
  }

  const dbCtx = openDatabase(":memory:");
  const now = new Date();
  dbCtx.db
    .insert(userTable)
    .values({
      id: LOCAL_USER.id,
      name: LOCAL_USER.name,
      email: "local@agent-remote.local",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
      username: LOCAL_USER.username,
      displayUsername: LOCAL_USER.username,
      role: LOCAL_USER.role,
      banned: false,
      disabledAgents: "[]",
    })
    .run();

  let proxyServer: ReturnType<typeof Bun.serve> | undefined;
  let proxyTokenStore: ReturnType<typeof createSessionProxyTokenStore> | undefined;

  if (placement === "inside") {
    proxyTokenStore = createSessionProxyTokenStore();
    const proxyApp = createStaticApiKeyProxyApp({
      store: proxyTokenStore,
      allowInternalUpstreamForTests: options.allowInternalUpstreamForTests,
    });
    proxyServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: proxyApp.fetch,
    });
  }

  let closed = false;
  const closeInfra = () => {
    if (closed) return;
    closed = true;
    try {
      proxyServer?.stop();
    } catch {
      // Ignore
    }
    try {
      dbCtx.close();
    } catch {
      // Ignore
    }
  };

  try {
    const gateway = await serveAcpOverChannel({
      channel: options.channel,
      db: dbCtx.db,
      user: LOCAL_USER,
      execCommand: {
        agentId: options.agentId,
        placement,
        tools,
        ...(options.cwd !== undefined ? { cwd: path.resolve(options.cwd) } : {}),
      },
      dataDir,
      localMode: {
        allowHome: Boolean(options.allowHome),
      },
      extraDeniedPaths: options.extraDeniedPaths,
      runtimes: options.runtimes,
      probeAgents: options.probeAgents,
      resolveHostApiKey: options.resolveHostApiKey,
      proxyServerPort: proxyServer?.port,
      proxyTokenStore,
      onCleanupComplete: () => {
        closeInfra();
        options.onCleanupComplete?.();
      },
    });

    return {
      connection: gateway.connection,
      proxyPort: proxyServer?.port,
      async close() {
        await gateway.dispose();
        closeInfra();
      },
    };
  } catch (err) {
    closeInfra();
    throw err;
  }
}

/**
 * Runs `agent-remote local` directly over `process.stdin` / `process.stdout`
 * speaking standard ACP v1 NDJSON with zero stdout pollution.
 */
export async function runLocalAcpStdio(options: LocalAcpOptions): Promise<number> {
  const session = await startLocalAcpSession({
    ...options,
    channel: {
      readable: process.stdin,
      writable: process.stdout,
    },
  });

  const onSignal = () => {
    void session.close().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await session.connection.closed;
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await session.close();
  }
}
