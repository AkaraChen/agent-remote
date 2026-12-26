import { afterEach, describe, expect, it } from "bun:test";
import { spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  client as createAcpClientApp,
  ndJsonStream,
  PROTOCOL_VERSION,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import {
  defineRuntime,
  UnsupportedOptionError,
  type Event as OarEvent,
  type McpServer,
  type RawEvent,
  type Runtime,
  type Session as OarSession,
  type SessionOptions,
} from "@botiverse/oar";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import { Client as Ssh2Client, utils as sshUtils } from "ssh2";
import { createAuth } from "../src/auth/index.ts";
import { loginToRemote, openRemoteAcpSession } from "../src/client/index.ts";
import { parseOpenSshPublicKey } from "../src/contracts/ssh-key.ts";
import {
  resolveHostStaticApiKeyForAgent,
  type HostApiKeyResolverFn,
} from "../src/credentials/index.ts";
import { openDatabase, user, userSshKeys, type DatabaseContext } from "../src/db/index.ts";
import {
  runCommandInsideSandboxWithRelays,
  startHostUnixRelay,
  writeSandboxRelayLauncher,
} from "../src/engine/sandbox-relay.ts";
import {
  createSessionProxyTokenStore,
  createStaticApiKeyProxyApp,
} from "../src/proxy/index.ts";
import { probeSandboxCapabilities, runInSandbox } from "../src/sandbox/index.ts";
import { startSshGatewayServer, type SshGatewayServer } from "../src/ssh/index.ts";
import { createWebApp } from "../src/web/index.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Helper to call a tool on an HTTP MCP server (used by our deterministic OAR test runtime).
 */
async function callHttpMcpTool(
  mcp: Extract<McpServer, { type: "http" }>,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const transport = new StreamableHTTPClientTransport(new URL(mcp.url), {
    requestInit: {
      headers: mcp.headers ? { ...mcp.headers } : {},
    },
  });
  const mcpClient = new McpClient({ name: "oar-test-runtime", version: "1.0.0" });
  await mcpClient.connect(transport);
  try {
    const res = await mcpClient.callTool({ name, arguments: args });
    const content = (res.content ?? []) as Array<{ type: string; text?: string }>;
    const text = content
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
    return { isError: Boolean(res.isError), text };
  } finally {
    await mcpClient.close().catch(() => {});
  }
}

/**
 * Creates a deterministic OAR `Runtime` via `defineRuntime` for E2E testing.
 * Supports:
 * - Calling the attached `workspace` HTTP MCP server (`Read`, `Write`, `Bash`)
 * - Running inside MXC `bubblewrap` when `placement === "inside"` via `spawnCommandInsideSandboxWithRelays`
 * - Tracking `disposed` / `aborted` state for fail-fast disconnect assertions
 */
function createDeterministicTestRuntime(params: {
  id?: string;
  forkMode?: string;
  onPrompt?: (input: string) => void;
  onSessionCreated?: (info: {
    sessionId: string;
    options: SessionOptions;
    state: { aborted: boolean; disposed: boolean };
  }) => void;
} = {}): Runtime {
  const id = params.id ?? "test-agent";

  return defineRuntime({
    id,
    ...(params.forkMode === "text" ? { refusedSessionOptions: { fork: "unsupported" } } : {}),
    installation: async () => ({
      kind: "available" as const,
      via: "bundled" as const,
    }),
    session: async (_installation, options: SessionOptions): Promise<OarSession> => {
      if (options.fork && params.forkMode === "late") throw new UnsupportedOptionError("fork", "not advertised");
      const sessionId = (!options.fork && options.resume) || `native_${crypto.randomUUID()}`;
      const state = { aborted: false, disposed: false };
      params.onSessionCreated?.({ sessionId, options, state });

      const rawRecords: RawEvent[] = [];
      const eventObservers = new Set<(e: OarEvent) => void>();
      const rawObservers = new Set<(r: RawEvent) => void>();
      let seq = 0;

      const emitFrame = (events: Array<Record<string, unknown>>) => {
        const currentSeq = seq++;
        const now = Date.now();
        const frame = {
          kind: "frame",
          sessionId,
          agentPath: [],
          seq: currentSeq,
          receivedAt: now,
          body: {
            type: "test",
            native: null,
            events,
          },
        } as unknown as RawEvent;
        rawRecords.push(frame);
        for (const obs of rawObservers) obs(frame);
        for (const ev of events) {
          const full = {
            ...ev,
            sessionId,
            agentPath: [],
            seq: currentSeq,
            receivedAt: now,
          } as unknown as OarEvent;
          for (const obs of eventObservers) obs(full);
        }
      };

      const httpMcp = options.mcpServers?.find(
        (m): m is Extract<McpServer, { type: "http" }> => "type" in m && m.type === "http",
      );

      const session = {
        id: sessionId,
        placement: "in_process" as const,
        capabilities: {
          queue: { durable: false },
          attribution: "none" as const,
          images: false,
        },
        events(observer: (e: OarEvent) => void) {
          eventObservers.add(observer);
          return () => {
            eventObservers.delete(observer);
          };
        },
        rawEvents(observer: (r: RawEvent) => void) {
          rawObservers.add(observer);
          return () => {
            rawObservers.delete(observer);
          };
        },
        records: () => rawRecords,
        graph: () => ({ rootId: sessionId, nodes: {}, edges: [] }),
        model: () => ({ value: "test-model", seq: -1 }),
        effort: () => ({ value: null, seq: -1 }),
        serviceTier: () => ({ value: null, seq: -1 }),
        usage: () => ({ value: { total: null }, seq: -1 }),
        contextUsage: () => ({ value: null, seq: -1 }),
        status: () => ({ value: { kind: "idle" as const }, seq: -1 }),
        queue: async () => ({
          kind: "rejected" as const,
          code: "unsupported" as const,
          reason: "not implemented",
          seq: seq,
          requestId: "req",
        }),
        steerOrQueue: async () => {
          throw new Error("not implemented");
        },
        deliver: async () => {
          throw new Error("not implemented");
        },
        abort: async () => {
          state.aborted = true;
          const reqSeq = seq++;
          const resSeq = seq++;
          const requestId = `abort_${reqSeq}`;
          const reqRec = {
            kind: "request",
            id: requestId,
            direction: "toRuntime",
            sessionId,
            agentPath: [],
            seq: reqSeq,
            receivedAt: Date.now(),
            body: { kind: "abort" },
          } as unknown as RawEvent;
          const resRec = {
            kind: "response",
            requestId,
            sessionId,
            agentPath: [],
            seq: resSeq,
            receivedAt: Date.now(),
            body: { kind: "accepted" },
          } as unknown as RawEvent;
          rawRecords.push(reqRec, resRec);
          for (const obs of rawObservers) {
            obs(reqRec);
            obs(resRec);
          }
          return {
            kind: "accepted" as const,
            seq: reqSeq,
            requestId,
            request: reqRec,
            response: resRec,
          };
        },
        dispose: async () => {
          state.disposed = true;
        },
        prompt: async (input: string, promptOpts?: { inputId?: string }) => {
          params.onPrompt?.(input);
          const reqSeq = seq++;
          const resSeq = seq++;
          const requestId = `prompt_${reqSeq}`;
          const inputId = promptOpts?.inputId;
          const reqRec = {
            kind: "request",
            id: requestId,
            direction: "toRuntime",
            sessionId,
            agentPath: [],
            seq: reqSeq,
            receivedAt: Date.now(),
            body: { kind: "prompt", input, ...(inputId ? { inputId } : {}) },
          } as unknown as RawEvent;
          const resRec = {
            kind: "response",
            requestId,
            sessionId,
            agentPath: [],
            seq: resSeq,
            receivedAt: Date.now(),
            body: { kind: "accepted" },
          } as unknown as RawEvent;
          rawRecords.push(reqRec, resRec);
          for (const obs of rawObservers) {
            obs(reqRec);
            obs(resRec);
          }
          const runPrompt = async () => {
            try {
              if (input.startsWith("READ:")) {
                const filePath = input.slice("READ:".length).trim();
                if (!httpMcp) throw new Error("No MCP server attached");
                const callId = `call_${crypto.randomUUID()}`;
                emitFrame([
                  {
                    kind: "tool_call_started",
                    callId,
                    tool: "Read",
                    server: "workspace",
                    toolName: "Read",
                    input: JSON.stringify({ path: filePath }),
                  },
                ]);
                const res = await callHttpMcpTool(httpMcp, "Read", { path: filePath });
                emitFrame([
                  {
                    kind: "tool_call_ended",
                    callId,
                    result: res.isError ? "failed" : "ok",
                    content: [{ kind: "text", text: res.text }],
                  },
                  { kind: "text_delta", text: `READ_OK:${res.text}` },
                  { kind: "turn_ended", outcome: { kind: "completed" } },
                ]);
                return;
              }

              if (input.startsWith("WRITE:")) {
                const rest = input.slice("WRITE:".length);
                const colonIdx = rest.indexOf(":");
                const filePath = rest.slice(0, colonIdx).trim();
                const content = rest.slice(colonIdx + 1);
                if (!httpMcp) throw new Error("No MCP server attached");
                const callId = `call_${crypto.randomUUID()}`;
                emitFrame([
                  {
                    kind: "tool_call_started",
                    callId,
                    tool: "Write",
                    server: "workspace",
                    toolName: "Write",
                    input: JSON.stringify({ path: filePath, content }),
                  },
                ]);
                const res = await callHttpMcpTool(httpMcp, "Write", {
                  path: filePath,
                  content,
                });
                emitFrame([
                  {
                    kind: "tool_call_ended",
                    callId,
                    result: res.isError ? "failed" : "ok",
                    content: [{ kind: "text", text: res.text }],
                  },
                  {
                    kind: "text_delta",
                    text: `${res.isError ? "WRITE_DENIED" : "WRITE_OK"}:${res.text}`,
                  },
                  { kind: "turn_ended", outcome: { kind: "completed" } },
                ]);
                return;
              }

              if (input.startsWith("BASH:")) {
                const cmd = input.slice("BASH:".length).trim();
                if (!httpMcp) throw new Error("No MCP server attached");
                const callId = `call_${crypto.randomUUID()}`;
                emitFrame([
                  {
                    kind: "tool_call_started",
                    callId,
                    tool: "Bash",
                    server: "workspace",
                    toolName: "Bash",
                    input: JSON.stringify({ command: cmd }),
                  },
                ]);
                const res = await callHttpMcpTool(httpMcp, "Bash", { command: cmd });
                emitFrame([
                  {
                    kind: "tool_call_ended",
                    callId,
                    result: res.isError ? "failed" : "ok",
                    content: [{ kind: "text", text: res.text }],
                  },
                  {
                    kind: "text_delta",
                    text: `${res.isError ? "BASH_ERR" : "BASH_OK"}:${res.text}`,
                  },
                  { kind: "turn_ended", outcome: { kind: "completed" } },
                ]);
                return;
              }

              if (input === "INSIDE_PROXY_CHECK") {
                const env = options.env ?? {};
                const sessionTempDir = env.AGENT_REMOTE_SANDBOX_TEMP_DIR;
                const workspaceRoot = env.AGENT_REMOTE_WORKSPACE_ROOT ?? options.cwd;
                const proxySocketPath = env.AGENT_REMOTE_PROXY_SOCKET;
                const proxySessionToken = env.AGENT_REMOTE_PROXY_TOKEN;
                const provider = env.AGENT_REMOTE_PROXY_PROVIDER ?? "openai";
                if (!sessionTempDir || !proxySocketPath || !proxySessionToken) {
                  throw new Error("Missing inside-sandbox relay environment variables");
                }

                // Write a probe script that runs inside MXC bubblewrap, checks env for real key,
                // and calls OPENAI_BASE_URL/v1/chat/completions through the UDS relay -> StaticApiKeyProxy.
                const probeScriptPath = path.join(sessionTempDir, "inside-probe.mjs");
                fs.writeFileSync(
                  probeScriptPath,
                  `const baseUrl = process.env.OPENAI_BASE_URL;
const apiKey = process.env.OPENAI_API_KEY;
const envDump = JSON.stringify(process.env);
const resp = await fetch(\`\${baseUrl}/v1/chat/completions\`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: \`Bearer \${apiKey}\`,
  },
  body: JSON.stringify({ model: "test", messages: [] }),
});
const body = await resp.json();
console.log(JSON.stringify({
  status: resp.status,
  hasRealKeyInEnv: envDump.includes("sk-real-secret-key"),
  apiKeyPrefix: apiKey?.slice(0, 8),
  upstream: body,
}));
`,
                  { mode: 0o700 },
                );

                const runRes = await runCommandInsideSandboxWithRelays({
                  workspaceRoot,
                  sessionTempDir,
                  spec: {
                    proxySocketPath,
                    proxySessionToken,
                    agentId: id,
                    provider,
                  },
                  targetArgv: [process.execPath, probeScriptPath],
                  timeoutMs: 15_000,
                });

                if (runRes.exitCode !== 0) {
                  throw new Error(`Sandbox probe failed (${runRes.exitCode}): ${runRes.stderr.trim()}`);
                }
                emitFrame([
                  { kind: "text_delta", text: runRes.stdout.trim() },
                  { kind: "turn_ended", outcome: { kind: "completed" } },
                ]);
                return;
              }

              emitFrame([
                { kind: "text_delta", text: `ECHO:${input}` },
                { kind: "turn_ended", outcome: { kind: "completed" } },
              ]);
            } catch (err) {
              emitFrame([
                {
                  kind: "text_delta",
                  text: `ERR:${err instanceof Error ? err.message : String(err)}`,
                },
                { kind: "turn_ended", outcome: { kind: "failed" } },
              ]);
            }
          };

          void runPrompt();
          return {
            kind: "accepted" as const,
            seq: reqSeq,
            requestId,
            request: reqRec,
            response: resRec,
          };
        },
      } as unknown as OarSession;

      return session;
    },
  });
}

async function setupServerFixture(options: {
  rateLimitPoints?: number;
  runtimes?: Runtime[];
  allowInternalProxyForTests?: boolean;
  dbPath?: string;
  resolveHostApiKey?: HostApiKeyResolverFn;
  onSessionCleanup?: () => void;
} = {}) {
  const rootDir = createTempDir("agent-remote-e2e-");
  const dbPath = options.dbPath ?? path.join(rootDir, "test.db");
  const dataDir = path.join(rootDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  const dbCtx: DatabaseContext = openDatabase(dbPath);
  const auth = createAuth({
    db: dbCtx.db,
    baseURL: "http://127.0.0.1:3000",
  });

  // Create alice and bob
  const aliceRes = await auth.api.createUser({
    body: {
      name: "Alice",
      email: "alice@example.com",
      password: "AlicePassword123!",
      role: "user",
      data: { username: "alice", displayUsername: "alice", disabledAgents: "[]" },
    },
  });
  const bobRes = await auth.api.createUser({
    body: {
      name: "Bob",
      email: "bob@example.com",
      password: "BobPassword123!",
      role: "user",
      data: { username: "bob", displayUsername: "bob", disabledAgents: "[]" },
    },
  });
  const bannedRes = await auth.api.createUser({
    body: {
      name: "Mallory",
      email: "mallory@example.com",
      password: "MalloryPassword123!",
      role: "user",
      data: { username: "mallory", displayUsername: "mallory", disabledAgents: "[]" },
    },
  });
  dbCtx.db.update(user).set({ banned: true }).where(eq(user.id, bannedRes.user.id)).run();

  // Add an Ed25519 SSH key for alice
  const aliceKeyPair = sshUtils.generateKeyPairSync("ed25519");
  const parsedPub = parseOpenSshPublicKey(aliceKeyPair.public);
  if (!parsedPub) throw new Error("Failed to parse generated Ed25519 key");
  dbCtx.db
    .insert(userSshKeys)
    .values({
      id: crypto.randomUUID(),
      userId: aliceRes.user.id,
      label: "alice-ed25519",
      publicKey: parsedPub.normalized,
      fingerprint: parsedPub.fingerprint,
      createdAt: new Date(),
    })
    .run();

  const proxyTokenStore = createSessionProxyTokenStore();
  const proxyApp = createStaticApiKeyProxyApp({
    store: proxyTokenStore,
    allowInternalUpstreamForTests: options.allowInternalProxyForTests ?? true,
  });
  const proxyServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: proxyApp.fetch,
  });

  const runtimes = options.runtimes ?? [createDeterministicTestRuntime()];
  const resolvedDb = path.resolve(dbPath);
  const sshServer: SshGatewayServer = await startSshGatewayServer({
    db: dbCtx.db,
    host: "127.0.0.1",
    port: 0,
    dataDir,
    extraDeniedPaths: [
      resolvedDb,
      `${resolvedDb}-wal`,
      `${resolvedDb}-shm`,
      `${resolvedDb}-journal`,
    ],
    runtimes,
    resolveHostApiKey: options.resolveHostApiKey ?? (() => null),
    proxyServerPort: proxyServer.port,
    proxyTokenStore,
    rateLimit: options.rateLimitPoints
      ? { points: options.rateLimitPoints, durationSeconds: 60, blockDurationSeconds: 60 }
      : undefined,
    onSessionCleanup: options.onSessionCleanup,
  });

  return {
    rootDir,
    dbPath,
    dataDir,
    dbCtx,
    auth,
    aliceId: aliceRes.user.id,
    bobId: bobRes.user.id,
    alicePrivateKey: aliceKeyPair.private,
    proxyTokenStore,
    proxyServer,
    sshServer,
    runtimes,
    async close() {
      await sshServer.close();
      proxyServer.stop();
      dbCtx.close();
    },
  };
}

describe("Stage 3: SSH2 native ACP gateway & ultra-thin client E2E", () => {
  it("authenticates with Argon2id password & Ed25519 key, persists stable host key, enforces rate limits & bans, and blocks non-ACP SSH surface", async () => {
    const fixture = await setupServerFixture({ rateLimitPoints: 3 });
    const configPath = path.join(fixture.rootDir, "client-config.json");
    const hostPort = `127.0.0.1:${fixture.sshServer.port}`;

    try {
      // 1. Password login + 0600 config persistence + TOFU fingerprint
      const loginRes = await loginToRemote({
        host: hostPort,
        username: "alice",
        password: "AlicePassword123!",
        configPath,
      });
      expect(loginRes.hostKeyFingerprint).toBe(fixture.sshServer.hostKeyFingerprint);
      expect(loginRes.hostKeyFingerprint.startsWith("SHA256:")).toBe(true);
      const stat = fs.statSync(configPath);
      expect(stat.mode & 0o777).toBe(0o600);

      // 2. Ed25519 public key authentication succeeds
      const keyLogin = await loginToRemote({
        host: hostPort,
        username: "alice",
        privateKey: fixture.alicePrivateKey,
        configPath,
      });
      expect(keyLogin.hostKeyFingerprint).toBe(fixture.sshServer.hostKeyFingerprint);

      // 3. Banned user is rejected
      await expect(
        loginToRemote({
          host: hostPort,
          username: "mallory",
          password: "MalloryPassword123!",
          configPath: path.join(fixture.rootDir, "mallory-config.json"),
        }),
      ).rejects.toThrow();

      // 4. Brute-force rate limiting blocks after 3 failed attempts (even with valid password after)
      for (let i = 0; i < 3; i++) {
        await expect(
          loginToRemote({
            host: hostPort,
            username: "bob",
            password: "WrongPassword!",
            configPath: path.join(fixture.rootDir, "bob-config.json"),
          }),
        ).rejects.toThrow();
      }
      await expect(
        loginToRemote({
          host: hostPort,
          username: "bob",
          password: "BobPassword123!",
          configPath: path.join(fixture.rootDir, "bob-config.json"),
        }),
      ).rejects.toThrow();

      // 5. Strict SSH surface hardening: reject pty, shell, arbitrary exec, and direct-tcpip
      const rawClient = new Ssh2Client();
      await new Promise<void>((resolve, reject) => {
        rawClient.once("ready", () => resolve());
        rawClient.once("error", reject);
        rawClient.connect({
          host: "127.0.0.1",
          port: fixture.sshServer.port,
          username: "alice",
          privateKey: fixture.alicePrivateKey,
        });
      });

      try {
        // Reject shell (with pty)
        await expect(
          new Promise<void>((resolve, reject) => {
            rawClient.shell((err) => {
              if (err) reject(err);
              else resolve();
            });
          }),
        ).rejects.toThrow();

        // Reject arbitrary exec
        await expect(
          new Promise<void>((resolve, reject) => {
            rawClient.exec("uname -a", (err) => {
              if (err) reject(err);
              else resolve();
            });
          }),
        ).rejects.toThrow();

        // Reject client-initiated direct-tcpip
        await expect(
          new Promise<void>((resolve, reject) => {
            rawClient.forwardOut("127.0.0.1", 12345, "127.0.0.1", fixture.proxyServer.port ?? 80, (err) => {
              if (err) reject(err);
              else resolve();
            });
          }),
        ).rejects.toThrow();

        // Reject disabled agent for alice
        fixture.dbCtx.db
          .update(user)
          .set({ disabledAgents: JSON.stringify(["test-agent"]) })
          .where(eq(user.id, fixture.aliceId))
          .run();

        await expect(
          new Promise<void>((resolve, reject) => {
            rawClient.exec("agent-remote-acp --agent test-agent --tools sandbox", (err) => {
              if (err) reject(err);
              else resolve();
            });
          }),
        ).rejects.toThrow();
      } finally {
        rawClient.end();
      }

      // 6. Restarting SSH server on the same DB preserves the exact host key fingerprint
      //    and `/api/admin/settings` never leaks `sshHostPrivateKeyPem`.
      const originalFingerprint = fixture.sshServer.hostKeyFingerprint;
      await fixture.sshServer.close();
      const restarted = await startSshGatewayServer({
        db: fixture.dbCtx.db,
        host: "127.0.0.1",
        port: 0,
        dataDir: fixture.dataDir,
        runtimes: fixture.runtimes,
      });
      try {
        expect(restarted.hostKeyFingerprint).toBe(originalFingerprint);
      } finally {
        await restarted.close();
      }

      // Verify /api/admin/settings does not contain sshHostPrivateKeyPem
      const webApp = createWebApp({ db: fixture.dbCtx.db, auth: fixture.auth });
      const adminRes = await fixture.auth.api.createUser({
        body: {
          name: "Admin",
          email: "admin@example.com",
          password: "AdminPassword123!",
          role: "admin",
          data: { username: "admin", displayUsername: "admin", disabledAgents: "[]" },
        },
      });
      expect(adminRes.user.id).toBeTruthy();
      const signInRes = await webApp.request("/api/auth/sign-in/username", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "AdminPassword123!" }),
      });
      const setCookie = signInRes.headers.get("set-cookie") ?? "";
      const settingsRes = await webApp.request("/api/admin/settings", {
        headers: { cookie: setCookie.split(";")[0] ?? "" },
      });
      const settingsText = await settingsRes.text();
      expect(settingsRes.status).toBe(200);
      expect(settingsText).not.toContain("sshHostPrivateKeyPem");
      expect(settingsText).not.toContain("OPENSSH PRIVATE KEY");
    } finally {
      await fixture.close();
    }
  });

  it("routes DSH skill discovery and calls over SSH and replaces the lease on load", async () => {
    const sessions: SessionOptions[] = [];
    const fixture = await setupServerFixture({ runtimes: [createDeterministicTestRuntime({
      id: "codex", onSessionCreated: ({ options }) => sessions.push(options),
    })] });
    const cwd = createTempDir("dsh-client-");
    const remote = await openRemoteAcpSession({
      host: `127.0.0.1:${fixture.sshServer.port}`, username: "alice",
      privateKey: fixture.alicePrivateKey, agentId: "codex", placement: "outside",
      tools: "client", cwd, configPath: path.join(fixture.rootDir, "client.json"),
    });
    const conn = createAcpClientApp({ name: "dsh-test" })
      .onNotification("session/update", () => {})
      .connect(ndJsonStream(Writable.toWeb(remote.channel) as WritableStream<Uint8Array>,
        Readable.toWeb(remote.channel) as unknown as ReadableStream<Uint8Array>));
    let expectedPath = "";
    const host = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname !== expectedPath || req.headers.get("host") !== `127.0.0.1:${host.port}` ||
            req.headers.has("authorization")) return new Response(null, { status: 403 });
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const rpc = await req.json() as {
          id: number; method: string; params?: { name: string; arguments: { name: string } };
        };
        const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: rpc.id, result });
        if (rpc.method === "initialize") return reply({
          protocolVersion: "2025-03-26", capabilities: { tools: {} },
          serverInfo: { name: "dsh-test", version: "1" },
        });
        if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (rpc.method === "tools/list") return reply({ tools: [{ name: "skill", inputSchema: { type: "object" } }] });
        if (rpc.method === "tools/call" && rpc.params?.name === "skill" && rpc.params.arguments.name === "dsh-doc") {
          return reply({ content: [{ type: "text", text: "full skill content" }] });
        }
        return new Response(null, { status: 400 });
      },
    });
    function lease(method: string, digit: string) {
      expectedPath = "/" + digit.repeat(64);
      const servers = [{ type: "http" as const, name: "dshteam_" + digit.repeat(16),
        url: `http://127.0.0.1:${host.port}${expectedPath}`, headers: [] }];
      remote.observeAcpFrame(JSON.stringify({ method, params: { mcpServers: servers } }));
      return servers;
    }
    const prompt = (sessionId: string) => conn.agent.request("session/prompt", {
      sessionId, prompt: [{ type: "text", text: "hello" }],
    });
    function endpoint(index: number) {
      const server = sessions[index]!.mcpServers![1]!;
      if (!("type" in server) || server.type !== "http") throw new Error("Expected HTTP");
      return server;
    }
    try {
      await conn.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "@zaimokuza/dsh-acp-adapter", version: "1" } });
      const { sessionId } = await conn.agent.request("session/new", { cwd, mcpServers: lease("session/new", "a") }) as { sessionId: string };
      await prompt(sessionId);
      expect(sessions[0]?.mcpServers?.map(s => s.name)).toEqual(["workspace", "dshteam_aaaaaaaaaaaaaaaa"]);
      const first = endpoint(0);
      const mcp = new McpClient({ name: "test", version: "1" });
      try {
        await mcp.connect(new StreamableHTTPClientTransport(new URL(first.url), {
          requestInit: { headers: first.headers },
        }));
        expect((await mcp.listTools()).tools.map(tool => tool.name)).toEqual(["skill"]);
        expect((await mcp.callTool({ name: "skill", arguments: { name: "dsh-doc" } })).content)
          .toEqual([{ type: "text", text: "full skill content" }]);
      } finally {
        await mcp.close();
      }
      await conn.agent.request("session/load", { cwd, sessionId, mcpServers: lease("session/load", "b") });
      expect((await fetch(first.url, { headers: first.headers })).status).toBe(404);
      await prompt(sessionId);
      expect((await callHttpMcpTool(endpoint(1), "skill", { name: "dsh-doc" })).text).toBe("full skill content");
    } finally {
      host.stop(true);
      conn.close();
      await remote.close();
      await fixture.close();
    }
  });

  it.each(["e2e-test", "@zaimokuza/dsh-acp-adapter"])("routes reverse SSH workspace permissions for %s", async (clientName) => {
    const dsh = clientName !== "e2e-test";
    const fixture = await setupServerFixture();
    const clientWorkspace = createTempDir("agent-remote-client-ws-");
    fs.writeFileSync(path.join(clientWorkspace, "hello.txt"), "hello from client machine\n", "utf8");

    const remote = await openRemoteAcpSession({
      host: `127.0.0.1:${fixture.sshServer.port}`,
      username: "alice",
      privateKey: fixture.alicePrivateKey,
      agentId: "test-agent",
      placement: "outside",
      tools: "client",
      cwd: clientWorkspace,
      configPath: path.join(fixture.rootDir, "client-cfg.json"),
    });

    const permissionRequests: RequestPermissionRequest[] = [];
    const updates: SessionNotification[] = [];
    let nextDecision: "allow_once" | "allow_always" | "reject_once" = "reject_once";

    const clientApp = createAcpClientApp({ name: "e2e-client" })
      .onNotification("session/update", ({ params }) => {
        updates.push(params);
      })
      .onRequest("session/request_permission", ({ params }): RequestPermissionResponse => {
        permissionRequests.push(params);
        return {
          outcome: {
            outcome: "selected",
            optionId: nextDecision,
          },
        };
      });

    const webWritable = Writable.toWeb(remote.channel) as unknown as WritableStream<Uint8Array>;
    const webReadable = Readable.toWeb(remote.channel) as unknown as ReadableStream<Uint8Array>;
    const conn = clientApp.connect(ndJsonStream(webWritable, webReadable));

    try {
      const init = await conn.agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: clientName, version: "1.0.0" },
      });
      expect(init.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(init.agentCapabilities?.loadSession).toBe(true);
      expect(init.agentCapabilities?.sessionCapabilities?.list).toBeDefined();
      expect(init.agentCapabilities?.sessionCapabilities?.fork).toBeDefined();

      const remoteFakeCwd = "/nonexistent/client/macos/Users/alice/my-repo";
      const { sessionId } = await conn.agent.request("session/new", {
        cwd: remoteFakeCwd,
        mcpServers: [],
      });
      expect(sessionId).toBeTruthy();

      // Verify server-side isolated stub directory was created instead of using remoteFakeCwd
      const expectedStubDir = path.join(
        fixture.dataDir,
        "client-stubs",
        fixture.aliceId,
        sessionId,
      );
      expect(fs.existsSync(expectedStubDir)).toBe(true);

      // 1. Read (read-only): succeeds without permission prompt
      updates.length = 0;
      const readRes = await conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "READ:hello.txt" }],
      });
      expect(readRes.stopReason).toBe("end_turn");
      expect(permissionRequests.length).toBe(0);
      const readText = updates
        .filter((u) => u.update.sessionUpdate === "agent_message_chunk")
        .map((u) => (u.update.sessionUpdate === "agent_message_chunk" && u.update.content.type === "text" ? u.update.content.text : ""))
        .join("");
      expect(readText).toContain("hello from client machine");

      // 2. Write with reject_once: MCP returns isError, client file MUST NOT be created
      updates.length = 0;
      nextDecision = "reject_once";
      const rejectRes = await conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "WRITE:blocked.txt:should not exist" }],
      });
      expect(rejectRes.stopReason).toBe("end_turn");
      expect(permissionRequests.length).toBe(1);
      expect(permissionRequests[0]?.toolCall.name).toBe("Write");
      expect(fs.existsSync(path.join(clientWorkspace, "blocked.txt"))).toBe(false);
      const rejectText = updates
        .filter((u) => u.update.sessionUpdate === "agent_message_chunk")
        .map((u) => (u.update.sessionUpdate === "agent_message_chunk" && u.update.content.type === "text" ? u.update.content.text : ""))
        .join("");
      expect(rejectText).toContain("WRITE_DENIED:");

      // 3. Write with allow_always: file IS created on client workspace
      updates.length = 0;
      nextDecision = dsh ? "allow_once" : "allow_always";
      const allowWriteRes = await conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "WRITE:allowed.txt:created via reverse tunnel" }],
      });
      expect(allowWriteRes.stopReason).toBe("end_turn");
      expect(permissionRequests.length).toBe(2);
      expect(fs.readFileSync(path.join(clientWorkspace, "allowed.txt"), "utf8")).toBe(
        "created via reverse tunnel",
      );

      // 4. Only standalone clients can cache a session grant
      const secondWriteRes = await conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "WRITE:allowed2.txt:second write" }],
      });
      expect(secondWriteRes.stopReason).toBe("end_turn");
      expect(permissionRequests.length).toBe(dsh ? 3 : 2);
      expect(fs.readFileSync(path.join(clientWorkspace, "allowed2.txt"), "utf8")).toBe(
        "second write",
      );

      // 5. Bash with allow_once: executes on client workspace
      updates.length = 0;
      nextDecision = "allow_once";
      const bashRes = await conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "BASH:cat allowed.txt" }],
      });
      expect(bashRes.stopReason).toBe("end_turn");
      expect(permissionRequests.length).toBe(dsh ? 4 : 3);
      expect(permissionRequests.at(-1)?.toolCall.name).toBe("Bash");
      for (const req of permissionRequests) {
        expect(req.options.map(o => o.kind)).toEqual(dsh
          ? ["allow_once", "reject_once"]
          : ["allow_once", "allow_always", "reject_once"]);
      }
      const bashText = updates
        .filter((u) => u.update.sessionUpdate === "agent_message_chunk")
        .map((u) => (u.update.sessionUpdate === "agent_message_chunk" && u.update.content.type === "text" ? u.update.content.text : ""))
        .join("");
      expect(bashText).toContain("created via reverse tunnel");
    } finally {
      conn.close();
      await remote.close();
      await fixture.close();
    }
  });

  it("runs Agent=outside × Tool=sandbox in server MXC bubblewrap workspace without touching client directory", async () => {
    const caps = probeSandboxCapabilities();
    if (!caps.canEnforceNoneNetwork) {
      return;
    }

    const fixture = await setupServerFixture();
    const clientWorkspace = createTempDir("agent-remote-client-untouched-");

    const remote = await openRemoteAcpSession({
      host: `127.0.0.1:${fixture.sshServer.port}`,
      username: "alice",
      privateKey: fixture.alicePrivateKey,
      agentId: "test-agent",
      placement: "outside",
      tools: "sandbox",
      cwd: clientWorkspace,
      configPath: path.join(fixture.rootDir, "client-cfg.json"),
    });

    const updates: SessionNotification[] = [];
    const clientApp = createAcpClientApp({ name: "e2e-sandbox-client" })
      .onNotification("session/update", ({ params }) => {
        updates.push(params);
      })
      .onRequest("session/request_permission", (): RequestPermissionResponse => ({
        outcome: { outcome: "selected", optionId: "allow_once" },
      }));

    const webWritable = Writable.toWeb(remote.channel) as unknown as WritableStream<Uint8Array>;
    const webReadable = Readable.toWeb(remote.channel) as unknown as ReadableStream<Uint8Array>;
    const conn = clientApp.connect(ndJsonStream(webWritable, webReadable));

    try {
      await conn.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION });
      const { sessionId } = await conn.agent.request("session/new", {
        cwd: clientWorkspace,
        mcpServers: [],
      });

      await conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "WRITE:sandbox-note.txt:written inside server sandbox" }],
      });

      updates.length = 0;
      await conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "BASH:cat sandbox-note.txt" }],
      });

      const bashText = updates
        .filter((u) => u.update.sessionUpdate === "agent_message_chunk")
        .map((u) => (u.update.sessionUpdate === "agent_message_chunk" && u.update.content.type === "text" ? u.update.content.text : ""))
        .join("");
      expect(bashText).toContain("written inside server sandbox");

      // Client directory must remain completely untouched
      expect(fs.existsSync(path.join(clientWorkspace, "sandbox-note.txt"))).toBe(false);
      // File exists in server's `<dataDir>/workspaces/<userId>/<sessionId>`
      const serverFile = path.join(
        fixture.dataDir,
        "workspaces",
        fixture.aliceId,
        sessionId,
        "sandbox-note.txt",
      );
      expect(fs.readFileSync(serverFile, "utf8")).toBe("written inside server sandbox");
    } finally {
      conn.close();
      await remote.close();
      await fixture.close();
    }
  });

  it("enforces static API key for placement=inside and runs inside real MXC bubblewrap via UDS relay to StaticApiKeyProxy", async () => {
    const caps = probeSandboxCapabilities();
    if (!caps.canEnforceNoneNetwork) {
      return;
    }

    const fakeHome = createTempDir("agent-remote-inside-home-");
    // Seed ONLY OAuth subscription files for claude & codex -> must be ignored!
    fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".claude", ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "oauth-token-must-not-allow-inside",
          expiresAt: "2099-01-01T00:00:00Z",
        },
      }),
    );
    fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".codex", "auth.json"),
      JSON.stringify({
        tokens: { access_token: "codex-oauth-must-not-allow-inside" },
      }),
    );

    // Local mock LLM upstream verifying that StaticApiKeyProxy injects the real API key
    const receivedAuthHeaders: string[] = [];
    const mockUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        receivedAuthHeaders.push(req.headers.get("authorization") ?? "");
        return Response.json({ ok: true, model: "mock-llm" });
      },
    });

    const fixture = await setupServerFixture({
      runtimes: [createDeterministicTestRuntime({ id: "codex" })],
      resolveHostApiKey: (agentId) => {
        const resolved = resolveHostStaticApiKeyForAgent(agentId, {
          homeDir: fakeHome,
          ignoreEnv: true,
        });
        if (!resolved) return null;
        return {
          ...resolved,
          upstreamBaseUrl: `http://127.0.0.1:${mockUpstream.port}`,
        };
      },
    });
    const clientWorkspace = createTempDir("agent-remote-inside-ws-");

    try {
      // 1. With ONLY OAuth credentials in fakeHome, --placement inside MUST be rejected
      await expect(
        openRemoteAcpSession({
          host: `127.0.0.1:${fixture.sshServer.port}`,
          username: "alice",
          privateKey: fixture.alicePrivateKey,
          agentId: "codex",
          placement: "inside",
          tools: "sandbox",
          cwd: clientWorkspace,
          configPath: path.join(fixture.rootDir, "inside-cfg.json"),
        }),
      ).rejects.toThrow();

      // 2. Write static OPENAI_API_KEY into fakeHome/.codex/auth.json -> automatically unlocks inside mode
      fs.writeFileSync(
        path.join(fakeHome, ".codex", "auth.json"),
        JSON.stringify({
          OPENAI_API_KEY: "sk-real-secret-key-9999",
        }),
      );

      const remote = await openRemoteAcpSession({
        host: `127.0.0.1:${fixture.sshServer.port}`,
        username: "alice",
        privateKey: fixture.alicePrivateKey,
        agentId: "codex",
        placement: "inside",
        tools: "sandbox",
        cwd: clientWorkspace,
        configPath: path.join(fixture.rootDir, "inside-cfg.json"),
      });

      const updates: SessionNotification[] = [];
      const clientApp = createAcpClientApp({ name: "e2e-inside-client" }).onNotification(
        "session/update",
        ({ params }) => {
          updates.push(params);
        },
      );

      const webWritable = Writable.toWeb(remote.channel) as unknown as WritableStream<Uint8Array>;
      const webReadable = Readable.toWeb(remote.channel) as unknown as ReadableStream<Uint8Array>;
      const conn = clientApp.connect(ndJsonStream(webWritable, webReadable));

      try {
        await conn.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION });
        const { sessionId } = await conn.agent.request("session/new", {
          cwd: clientWorkspace,
          mcpServers: [],
        });

        // A session proxy token ar_sess_* should be active right now
        expect(fixture.proxyTokenStore.size).toBe(1);

        updates.length = 0;
        const promptRes = await conn.agent.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "INSIDE_PROXY_CHECK" }],
        });
        expect(promptRes.stopReason).toBe("end_turn");

        const outText = updates
          .filter((u) => u.update.sessionUpdate === "agent_message_chunk")
          .map((u) => (u.update.sessionUpdate === "agent_message_chunk" && u.update.content.type === "text" ? u.update.content.text : ""))
          .join("");
        const parsed = JSON.parse(outText) as {
          status: number;
          hasRealKeyInEnv: boolean;
          apiKeyPrefix: string;
          upstream: { ok: boolean; model: string };
        };

        expect(parsed.status).toBe(200);
        expect(parsed.hasRealKeyInEnv).toBe(false);
        expect(parsed.apiKeyPrefix).toBe("ar_sess_");
        expect(parsed.upstream).toEqual({ ok: true, model: "mock-llm" });
        expect(receivedAuthHeaders).toEqual(["Bearer sk-real-secret-key-9999"]);
      } finally {
        conn.close();
        await remote.close();
      }

      // Wait briefly for server disconnect fail-fast cleanup to revoke the ar_sess_* token
      await Bun.sleep(150);
      expect(fixture.proxyTokenStore.size).toBe(0);
    } finally {
      mockUpstream.stop();
      await fixture.close();
    }
  });

  it.each(["native", "text", "late"])("persists fork history and enforces isolation (%s)", async (forkMode) => {
    const textFork = forkMode !== "native";
    const inputs: string[] = [];
    const createdStates: Array<{ aborted: boolean; disposed: boolean }> = [];
    const opens: Array<{ sessionId: string; options: SessionOptions }> = [];
    let cleanupCount = 0;

    const runtime = createDeterministicTestRuntime({
      forkMode, onPrompt: input => inputs.push(input),
      onSessionCreated: ({ state, sessionId, options }) => {
        opens.push({ sessionId, options });
        createdStates.push(state);
      },
    });
    const otherRuntime = createDeterministicTestRuntime({ id: "other-agent" });

    const fixture = await setupServerFixture({
      runtimes: [runtime, otherRuntime],
      onSessionCleanup: () => {
        cleanupCount += 1;
      },
    });

    const clientWorkspace = createTempDir("agent-remote-history-ws-");
    let aliceSessionId = "";

    try {
      // 1. Alice creates a session and runs a prompt, then disconnects
      const aliceConn1 = await openRemoteAcpSession({
        host: `127.0.0.1:${fixture.sshServer.port}`,
        username: "alice",
        privateKey: fixture.alicePrivateKey,
        agentId: "test-agent",
        placement: "outside",
        tools: "sandbox",
        cwd: clientWorkspace,
        configPath: path.join(fixture.rootDir, "alice-cfg.json"),
      });

      const app1 = createAcpClientApp({ name: "alice-1" }).onNotification(
        "session/update",
        () => {},
      );
      const c1 = app1.connect(
        ndJsonStream(
          Writable.toWeb(aliceConn1.channel) as unknown as WritableStream<Uint8Array>,
          Readable.toWeb(aliceConn1.channel) as unknown as ReadableStream<Uint8Array>,
        ),
      );

      await c1.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION });
      const created = await c1.agent.request("session/new", {
        cwd: clientWorkspace,
        mcpServers: [],
      });
      aliceSessionId = created.sessionId;

      await c1.agent.request("session/prompt", {
        sessionId: aliceSessionId,
        prompt: [{ type: "text", text: "Remember this conversation" }],
      });

      // Disconnect before the first child prompt to exercise the persisted history cutoff.
      const pendingFork = forkMode === "text" ? await c1.agent.request("session/fork", {
        sessionId: aliceSessionId, cwd: clientWorkspace, mcpServers: [],
      }) : undefined;

      // Disconnect abruptly and verify fail-fast cleanup
      c1.close();
      await aliceConn1.close();
      await Bun.sleep(150);

      expect(cleanupCount).toBeGreaterThanOrEqual(1);
      expect(createdStates[0]?.aborted).toBe(true);
      expect(createdStates[0]?.disposed).toBe(true);

      // 2. Alice reconnects, lists sessions, and loads her session with full replay
      const aliceConn2 = await openRemoteAcpSession({
        host: `127.0.0.1:${fixture.sshServer.port}`,
        username: "alice",
        privateKey: fixture.alicePrivateKey,
        agentId: "test-agent",
        placement: "outside",
        tools: "sandbox",
        cwd: clientWorkspace,
        configPath: path.join(fixture.rootDir, "alice-cfg.json"),
      });

      const replayed: SessionNotification[] = [];
      const app2 = createAcpClientApp({ name: "alice-2" }).onNotification(
        "session/update",
        ({ params }) => {
          replayed.push(params);
        },
      );
      const c2 = app2.connect(
        ndJsonStream(
          Writable.toWeb(aliceConn2.channel) as unknown as WritableStream<Uint8Array>,
          Readable.toWeb(aliceConn2.channel) as unknown as ReadableStream<Uint8Array>,
        ),
      );

      try {
        await c2.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION });
        const listRes = await c2.agent.request("session/list", { cwd: clientWorkspace });
        expect(listRes.sessions.length).toBe(pendingFork ? 2 : 1);
        expect(listRes.sessions.find(row => row.sessionId === aliceSessionId)?.title).toContain("Remember this conversation");
        if (pendingFork) {
          expect(listRes.sessions.find(row => row.sessionId === pendingFork.sessionId)?.title).toStartWith("[文本分叉]");
        }

        await c2.agent.request("session/load", {
          sessionId: aliceSessionId,
          cwd: clientWorkspace,
          mcpServers: [],
        });

        expect(replayed.length).toBeGreaterThanOrEqual(2);
        expect(replayed[0]?.update.sessionUpdate).toBe("user_message_chunk");
        expect(replayed[1]?.update.sessionUpdate).toBe("agent_message_chunk");
        if (replayed[1]?.update.sessionUpdate === "agent_message_chunk" && replayed[1].update.content.type === "text") {
          expect(replayed[1].update.content.text).toBe("ECHO:Remember this conversation");
        }

        let invalidCursorErr: unknown = null;
        try {
          await c2.agent.request("session/fork", {
            sessionId: aliceSessionId, cwd: clientWorkspace, mcpServers: [], cursorId: "unknown",
          });
        } catch (err) {
          invalidCursorErr = err;
        }
        expect(invalidCursorErr).toBeTruthy();
        const fork = pendingFork ?? await c2.agent.request("session/fork", {
          sessionId: aliceSessionId, cwd: clientWorkspace, mcpServers: [],
        });
        expect(fork.sessionId).not.toBe(aliceSessionId);
        if (textFork) {
          expect(fork._meta?.["agent-share/forkMode"]).toBe("text");
          expect(opens).toHaveLength(1);
        } else {
          expect(opens[1]?.options.resume).toBe(opens[0]?.sessionId);
          expect(opens[1]?.options.fork).toEqual({});
        }
        const original = replayed.map((event) => event.update);
        replayed.length = 0;
        await c2.agent.request("session/load", {
          sessionId: fork.sessionId, cwd: clientWorkspace, mcpServers: [],
        });
        expect(replayed.map((event) => event.update)).toEqual(original);
        await c2.agent.request("session/prompt", {
          sessionId: fork.sessionId, prompt: [{ type: "text", text: "child only" }],
        });
        expect(opens[1]?.sessionId).not.toBe(opens[0]?.sessionId);
        if (textFork) {
          expect(opens[1]?.options.resume).toBeUndefined();
          expect(opens[1]?.options.fork).toBeUndefined();
          expect(inputs[1]).toContain("ECHO:Remember this conversation");
          expect(inputs[1]).toEndWith("child only");
          await c2.agent.request("session/prompt", {
            sessionId: fork.sessionId, prompt: [{ type: "text", text: "next" }],
          });
          expect(inputs[2]).toBe("next");
        } else {
          expect(inputs[1]).toBe("child only");
        }
        replayed.length = 0;
        await c2.agent.request("session/load", {
          sessionId: aliceSessionId, cwd: clientWorkspace, mcpServers: [],
        });
        expect(replayed.map((event) => event.update)).toEqual(original);
      } finally {
        c2.close();
        await aliceConn2.close();
      }

      // 3. Alice connects with a DIFFERENT agent (--agent other-agent): CANNOT list or load test-agent's session
      const aliceOtherAgent = await openRemoteAcpSession({
        host: `127.0.0.1:${fixture.sshServer.port}`,
        username: "alice",
        privateKey: fixture.alicePrivateKey,
        agentId: "other-agent",
        placement: "outside",
        tools: "sandbox",
        cwd: clientWorkspace,
        configPath: path.join(fixture.rootDir, "alice-cfg.json"),
      });

      const otherApp = createAcpClientApp({ name: "alice-other-agent" });
      const cOther = otherApp.connect(
        ndJsonStream(
          Writable.toWeb(aliceOtherAgent.channel) as unknown as WritableStream<Uint8Array>,
          Readable.toWeb(aliceOtherAgent.channel) as unknown as ReadableStream<Uint8Array>,
        ),
      );
      try {
        await cOther.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION });
        const otherList = await cOther.agent.request("session/list", {});
        expect(otherList.sessions).toEqual([]);
        let otherForkErr: unknown = null;
        try {
          await cOther.agent.request("session/fork", {
            sessionId: aliceSessionId, cwd: clientWorkspace, mcpServers: [],
          });
        } catch (err) {
          otherForkErr = err;
        }
        expect(otherForkErr).toBeTruthy();
        let otherLoadErr: unknown = null;
        try {
          await cOther.agent.request("session/load", {
            sessionId: aliceSessionId,
            cwd: clientWorkspace,
            mcpServers: [],
          });
        } catch (err) {
          otherLoadErr = err;
        }
        expect(otherLoadErr).toBeTruthy();
      } finally {
        cOther.close();
        await aliceOtherAgent.close();
      }

      // 4. Bob connects: CANNOT list or load Alice's session (cross-user isolation)
      const bobConn = await openRemoteAcpSession({
        host: `127.0.0.1:${fixture.sshServer.port}`,
        username: "bob",
        password: "BobPassword123!",
        agentId: "test-agent",
        placement: "outside",
        tools: "sandbox",
        cwd: clientWorkspace,
        configPath: path.join(fixture.rootDir, "bob-cfg.json"),
      });

      const bobApp = createAcpClientApp({ name: "bob" });
      const cBob = bobApp.connect(
        ndJsonStream(
          Writable.toWeb(bobConn.channel) as unknown as WritableStream<Uint8Array>,
          Readable.toWeb(bobConn.channel) as unknown as ReadableStream<Uint8Array>,
        ),
      );

      try {
        await cBob.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION });
        const bobList = await cBob.agent.request("session/list", {});
        expect(bobList.sessions).toEqual([]);

        let bobForkErr: unknown = null;
        try {
          await cBob.agent.request("session/fork", {
            sessionId: aliceSessionId, cwd: clientWorkspace, mcpServers: [],
          });
        } catch (err) {
          bobForkErr = err;
        }
        expect(bobForkErr).toBeTruthy();
        let bobLoadErr: unknown = null;
        try {
          await cBob.agent.request("session/load", {
            sessionId: aliceSessionId,
            cwd: clientWorkspace,
            mcpServers: [],
          });
        } catch (err) {
          bobLoadErr = err;
        }
        expect(bobLoadErr).toBeTruthy();
      } finally {
        cBob.close();
        await bobConn.close();
      }
    } finally {
      await fixture.close();
    }
  });

  it("runs real via:'executable' runtime for Agent=inside × Tool=client through MXC spawnWithExtendedOptions, reaching StaticApiKeyProxy, exact-port MCP reverse tunnel, and blocking server DB in deniedPaths", async () => {
    const caps = probeSandboxCapabilities();
    if (!caps.canEnforceNoneNetwork) {
      return;
    }

    // Create an executable agent script that runs inside the MXC sandbox when OAR spawns it.
    const binDir = createTempDir("agent-remote-exec-rt-");
    const agentBinPath = path.join(binDir, "fake-cli-agent.sh");
    const agentScriptPath = path.join(binDir, "fake-cli-agent.mjs");

    fs.writeFileSync(
      agentScriptPath,
      `import fs from "node:fs";

const [mcpUrl, mcpToken, dbPathToProbe] = process.argv.slice(2);
const envDump = JSON.stringify(process.env);
const hasRealKeyInEnv = envDump.includes("sk-exec-inside-secret");

// 1. Call StaticApiKeyProxy via OPENAI_BASE_URL (UDS relay)
const llmResp = await fetch(\`\${process.env.OPENAI_BASE_URL}/v1/chat/completions\`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: \`Bearer \${process.env.OPENAI_API_KEY}\`,
  },
  body: JSON.stringify({ model: "exec-test", messages: [] }),
});
const llmBody = await llmResp.json();

// 2. Call the EXACT OAR-provided MCP URL (http://127.0.0.1:<mcpPort>/mcp) -> UDS relay -> SSH reverse tunnel -> client!
const mcpInit = await fetch(mcpUrl, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: \`Bearer \${mcpToken}\`,
  },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "inside-exec", version: "1.0.0" },
    },
  }),
});
const mcpSessionId = mcpInit.headers.get("mcp-session-id");
const writeHeaders = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  authorization: \`Bearer \${mcpToken}\`,
};
if (mcpSessionId) {
  writeHeaders["mcp-session-id"] = mcpSessionId;
}
const mcpWriteResp = await fetch(mcpUrl, {
  method: "POST",
  headers: writeHeaders,
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "Write",
      arguments: {
        path: "from-inside-exec.txt",
        content: "written from MXC inside executable over exact-port MCP relay",
      },
    },
  }),
});
const mcpWriteStatus = mcpWriteResp.status;
const mcpWriteText = await mcpWriteResp.text();

// 3. Verify file-level extraDeniedPaths blocks reading the server SQLite DB
//    even though its parent directory (binDir) is mounted extraReadonly!
let dbReadErrorCode = null;
let dbReadErrorMessage = null;
try {
  fs.readFileSync(dbPathToProbe);
} catch (err) {
  dbReadErrorCode = err?.code ?? null;
  dbReadErrorMessage = err?.message ?? String(err);
}

console.log(JSON.stringify({
  hasRealKeyInEnv,
  apiKeyPrefix: process.env.OPENAI_API_KEY?.slice(0, 8),
  llmStatus: llmResp.status,
  llmBody,
  mcpWriteStatus,
  mcpWriteOk: mcpWriteText.includes("Wrote"),
  dbReadBlocked: dbReadErrorCode !== null,
  dbReadErrorCode,
  dbReadErrorMessage,
}));
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      agentBinPath,
      `#!/bin/sh
exec "${process.execPath}" "${agentScriptPath}" "$@"
`,
      { mode: 0o755 },
    );

    let serverDbPath = "";

    const execRuntime = defineRuntime({
      id: "exec-agent",
      installation: async () => ({
        kind: "available" as const,
        via: "executable" as const,
        command: agentBinPath,
        version: "1.0.0",
      }),
      session: async (installation, options: SessionOptions): Promise<OarSession> => {
        if (installation.via !== "executable") {
          throw new Error("Expected executable installation");
        }
        const sessionId = `exec_${crypto.randomUUID()}`;
        const rawRecords: RawEvent[] = [];
        const eventObservers = new Set<(e: OarEvent) => void>();
        const rawObservers = new Set<(r: RawEvent) => void>();
        let seq = 0;

        const emitFrame = (events: Array<Record<string, unknown>>) => {
          const currentSeq = seq++;
          const now = Date.now();
          const frame = {
            kind: "frame",
            sessionId,
            agentPath: [],
            seq: currentSeq,
            receivedAt: now,
            body: { type: "exec", native: null, events },
          } as unknown as RawEvent;
          rawRecords.push(frame);
          for (const obs of rawObservers) obs(frame);
          for (const ev of events) {
            const full = {
              ...ev,
              sessionId,
              agentPath: [],
              seq: currentSeq,
              receivedAt: now,
            } as unknown as OarEvent;
            for (const obs of eventObservers) obs(full);
          }
        };

        const httpMcp = options.mcpServers?.find(
          (m): m is Extract<McpServer, { type: "http" }> => "type" in m && m.type === "http",
        );

        return {
          id: sessionId,
          placement: "isolated" as const,
          capabilities: { queue: { durable: false }, attribution: "none" as const, images: false },
          events: (obs: (e: OarEvent) => void) => {
            eventObservers.add(obs);
            return () => eventObservers.delete(obs);
          },
          rawEvents: (obs: (r: RawEvent) => void) => {
            rawObservers.add(obs);
            return () => rawObservers.delete(obs);
          },
          records: () => rawRecords,
          graph: () => ({ rootId: sessionId, nodes: {}, edges: [] }),
          model: () => ({ value: "exec-model", seq: -1 }),
          effort: () => ({ value: null, seq: -1 }),
          serviceTier: () => ({ value: null, seq: -1 }),
          usage: () => ({ value: { total: null }, seq: -1 }),
          contextUsage: () => ({ value: null, seq: -1 }),
          status: () => ({ value: { kind: "idle" as const }, seq: -1 }),
          queue: async () => {
            throw new Error("not implemented");
          },
          steerOrQueue: async () => {
            throw new Error("not implemented");
          },
          deliver: async () => {
            throw new Error("not implemented");
          },
          abort: async () => ({
            kind: "accepted" as const,
            seq: seq++,
            requestId: "abort",
            request: {} as RawEvent,
            response: {} as RawEvent,
          }),
          dispose: async () => {},
          prompt: async (_input: string, promptOpts?: { inputId?: string }) => {
            const reqSeq = seq++;
            const resSeq = seq++;
            const requestId = `prompt_${reqSeq}`;
            const reqRec = {
              kind: "request",
              id: requestId,
              direction: "toRuntime",
              sessionId,
              agentPath: [],
              seq: reqSeq,
              receivedAt: Date.now(),
              body: { kind: "prompt", input: _input, ...(promptOpts?.inputId ? { inputId: promptOpts.inputId } : {}) },
            } as unknown as RawEvent;
            const resRec = {
              kind: "response",
              requestId,
              sessionId,
              agentPath: [],
              seq: resSeq,
              receivedAt: Date.now(),
              body: { kind: "accepted" },
            } as unknown as RawEvent;
            rawRecords.push(reqRec, resRec);
            for (const obs of rawObservers) {
              obs(reqRec);
              obs(resRec);
            }

            void (async () => {
              try {
                if (!httpMcp) throw new Error("Missing HTTP MCP server in options.mcpServers");
                const mcpToken = (httpMcp.headers?.Authorization ?? "").replace(/^Bearer\s+/i, "");

                // Spawn the wrapped executable command (`installation.command`) directly,
                // just as a real OAR executable runtime adapter does!
                const child = spawnChild(
                  installation.command,
                  [httpMcp.url, mcpToken, serverDbPath],
                  { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] },
                );
                const outChunks: Buffer[] = [];
                const errChunks: Buffer[] = [];
                child.stdout?.on("data", (c: Buffer) => outChunks.push(c));
                child.stderr?.on("data", (c: Buffer) => errChunks.push(c));
                const exitCode = await new Promise<number | null>((resolve, reject) => {
                  child.once("error", reject);
                  child.once("close", (code) => resolve(code));
                });
                const stdout = Buffer.concat(outChunks).toString("utf8").trim();
                const stderr = Buffer.concat(errChunks).toString("utf8").trim();
                if (exitCode !== 0) {
                  throw new Error(`Executable exited ${exitCode}: ${stderr}`);
                }
                emitFrame([
                  { kind: "text_delta", text: stdout },
                  { kind: "turn_ended", outcome: { kind: "completed" } },
                ]);
              } catch (err) {
                emitFrame([
                  { kind: "text_delta", text: `ERR:${err instanceof Error ? err.message : String(err)}` },
                  { kind: "turn_ended", outcome: { kind: "failed" } },
                ]);
              }
            })();

            return {
              kind: "accepted" as const,
              seq: reqSeq,
              requestId,
              request: reqRec,
              response: resRec,
            };
          },
        } as unknown as OarSession;
      },
    });

    const fakeExecHome = createTempDir("agent-remote-exec-inside-home-");
    fs.mkdirSync(path.join(fakeExecHome, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeExecHome, ".codex", "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-exec-inside-secret-4242" }),
    );

    const receivedAuthHeaders: string[] = [];
    const mockUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        receivedAuthHeaders.push(req.headers.get("authorization") ?? "");
        return Response.json({ ok: true, from: "exec-upstream" });
      },
    });

    // Put the server SQLite DB inside `binDir` (co-located with `fake-cli-agent.sh`,
    // which IS mounted `extraReadonly`), so only file-level `extraDeniedPaths` can block it!
    const coLocatedDbPath = path.join(binDir, "co-located-agent-remote.db");
    const fixture = await setupServerFixture({
      runtimes: [execRuntime],
      dbPath: coLocatedDbPath,
      resolveHostApiKey: (agentId) => {
        if (agentId !== "exec-agent") return null;
        const resolved = resolveHostStaticApiKeyForAgent("codex", {
          homeDir: fakeExecHome,
          ignoreEnv: true,
        });
        if (!resolved) return null;
        return {
          ...resolved,
          upstreamBaseUrl: `http://127.0.0.1:${mockUpstream.port}`,
        };
      },
    });
    serverDbPath = fixture.dbPath;
    const clientWorkspace = createTempDir("agent-remote-inside-client-ws-");

    try {
      const remote = await openRemoteAcpSession({
        host: `127.0.0.1:${fixture.sshServer.port}`,
        username: "alice",
        privateKey: fixture.alicePrivateKey,
        agentId: "exec-agent",
        placement: "inside",
        tools: "client",
        cwd: clientWorkspace,
        configPath: path.join(fixture.rootDir, "exec-inside-cfg.json"),
      });

      const updates: SessionNotification[] = [];
      const clientApp = createAcpClientApp({ name: "e2e-inside-exec-client" })
        .onNotification("session/update", ({ params }) => {
          updates.push(params);
        })
        .onRequest("session/request_permission", (): RequestPermissionResponse => ({
          outcome: { outcome: "selected", optionId: "allow_once" },
        }));

      const conn = clientApp.connect(
        ndJsonStream(
          Writable.toWeb(remote.channel) as unknown as WritableStream<Uint8Array>,
          Readable.toWeb(remote.channel) as unknown as ReadableStream<Uint8Array>,
        ),
      );

      try {
        await conn.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION });
        const { sessionId } = await conn.agent.request("session/new", {
          cwd: "/nonexistent/client/inside/repo",
          mcpServers: [],
        });

        updates.length = 0;
        const promptRes = await conn.agent.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "RUN_INSIDE_EXEC" }],
        });
        expect(promptRes.stopReason).toBe("end_turn");

        const outText = updates
          .filter((u) => u.update.sessionUpdate === "agent_message_chunk")
          .map((u) =>
            u.update.sessionUpdate === "agent_message_chunk" && u.update.content.type === "text"
              ? u.update.content.text
              : "",
          )
          .join("");
        const parsed = JSON.parse(outText) as {
          hasRealKeyInEnv: boolean;
          apiKeyPrefix: string;
          llmStatus: number;
          llmBody: { ok: boolean; from: string };
          mcpWriteStatus: number;
          mcpWriteOk: boolean;
          dbReadBlocked: boolean;
          dbReadErrorCode: string | null;
          dbReadErrorMessage: string | null;
        };

        expect(parsed.hasRealKeyInEnv).toBe(false);
        expect(parsed.apiKeyPrefix).toBe("ar_sess_");
        expect(parsed.llmStatus).toBe(200);
        expect(parsed.llmBody).toEqual({ ok: true, from: "exec-upstream" });
        expect(receivedAuthHeaders).toEqual(["Bearer sk-exec-inside-secret-4242"]);
        expect(parsed.mcpWriteStatus).toBe(200);
        expect(parsed.mcpWriteOk).toBe(true);
        expect(parsed.dbReadBlocked).toBe(true);
        expect(parsed.dbReadErrorCode).toBe("EACCES");

        // File was written on the client machine through exact-port MCP relay + reverse SSH tunnel!
        expect(fs.readFileSync(path.join(clientWorkspace, "from-inside-exec.txt"), "utf8")).toBe(
          "written from MXC inside executable over exact-port MCP relay",
        );
      } finally {
        conn.close();
        await remote.close();
      }
    } finally {
      mockUpstream.stop();
      await fixture.close();
    }
  });

  it("bridges MCP via hidden __mcp-remote --no-oauth stdio subcommand when runtime refuses mcpServerCredentials", async () => {
    let observedMcpArgs: readonly string[] | undefined;

    const stdioOnlyRuntime = defineRuntime({
      id: "stdio-mcp-agent",
      refusedSessionOptions: {
        mcpServerCredentials: "HTTP MCP headers unsupported",
      },
      installation: async () => ({
        kind: "available" as const,
        via: "bundled" as const,
      }),
      session: async (_installation, options: SessionOptions): Promise<OarSession> => {
        const sessionId = `stdio_${crypto.randomUUID()}`;
        const rawRecords: RawEvent[] = [];
        const eventObservers = new Set<(e: OarEvent) => void>();
        const rawObservers = new Set<(r: RawEvent) => void>();
        let seq = 0;

        const emitFrame = (events: Array<Record<string, unknown>>) => {
          const currentSeq = seq++;
          const now = Date.now();
          const frame = {
            kind: "frame",
            sessionId,
            agentPath: [],
            seq: currentSeq,
            receivedAt: now,
            body: { type: "stdio", native: null, events },
          } as unknown as RawEvent;
          rawRecords.push(frame);
          for (const obs of rawObservers) obs(frame);
          for (const ev of events) {
            const full = {
              ...ev,
              sessionId,
              agentPath: [],
              seq: currentSeq,
              receivedAt: now,
            } as unknown as OarEvent;
            for (const obs of eventObservers) obs(full);
          }
        };

        const stdioMcp = options.mcpServers?.find(
          (m): m is Extract<McpServer, { command: string }> => "command" in m,
        );
        observedMcpArgs = stdioMcp?.args;

        return {
          id: sessionId,
          placement: "in_process" as const,
          capabilities: { queue: { durable: false }, attribution: "none" as const, images: false },
          events: (obs: (e: OarEvent) => void) => {
            eventObservers.add(obs);
            return () => eventObservers.delete(obs);
          },
          rawEvents: (obs: (r: RawEvent) => void) => {
            rawObservers.add(obs);
            return () => rawObservers.delete(obs);
          },
          records: () => rawRecords,
          graph: () => ({ rootId: sessionId, nodes: {}, edges: [] }),
          model: () => ({ value: "stdio-model", seq: -1 }),
          effort: () => ({ value: null, seq: -1 }),
          serviceTier: () => ({ value: null, seq: -1 }),
          usage: () => ({ value: { total: null }, seq: -1 }),
          contextUsage: () => ({ value: null, seq: -1 }),
          status: () => ({ value: { kind: "idle" as const }, seq: -1 }),
          queue: async () => {
            throw new Error("not implemented");
          },
          steerOrQueue: async () => {
            throw new Error("not implemented");
          },
          deliver: async () => {
            throw new Error("not implemented");
          },
          abort: async () => ({
            kind: "accepted" as const,
            seq: seq++,
            requestId: "abort",
            request: {} as RawEvent,
            response: {} as RawEvent,
          }),
          dispose: async () => {},
          prompt: async (input: string, promptOpts?: { inputId?: string }) => {
            const reqSeq = seq++;
            const resSeq = seq++;
            const requestId = `prompt_${reqSeq}`;
            const reqRec = {
              kind: "request",
              id: requestId,
              direction: "toRuntime",
              sessionId,
              agentPath: [],
              seq: reqSeq,
              receivedAt: Date.now(),
              body: { kind: "prompt", input, ...(promptOpts?.inputId ? { inputId: promptOpts.inputId } : {}) },
            } as unknown as RawEvent;
            const resRec = {
              kind: "response",
              requestId,
              sessionId,
              agentPath: [],
              seq: resSeq,
              receivedAt: Date.now(),
              body: { kind: "accepted" },
            } as unknown as RawEvent;
            rawRecords.push(reqRec, resRec);
            for (const obs of rawObservers) {
              obs(reqRec);
              obs(resRec);
            }

            void (async () => {
              try {
                if (!stdioMcp) throw new Error("Expected stdio MCP server fallback");
                const transport = new StdioClientTransport({
                  command: stdioMcp.command,
                  args: [...(stdioMcp.args ?? [])],
                  stderr: "ignore",
                });
                const mcpClient = new McpClient({ name: "stdio-bridge-test", version: "1.0.0" });
                await mcpClient.connect(transport);
                try {
                  const res = await mcpClient.callTool({
                    name: "Read",
                    arguments: { path: "stdio-test.txt" },
                  });
                  const content = (res.content ?? []) as Array<{ type: string; text?: string }>;
                  const text = content
                    .filter((c) => c.type === "text" && typeof c.text === "string")
                    .map((c) => c.text)
                    .join("\n");
                  emitFrame([
                    { kind: "text_delta", text: `STDIO_READ:${text}` },
                    { kind: "turn_ended", outcome: { kind: "completed" } },
                  ]);
                } finally {
                  await mcpClient.close().catch(() => {});
                }
              } catch (err) {
                emitFrame([
                  { kind: "text_delta", text: `ERR:${err instanceof Error ? err.message : String(err)}` },
                  { kind: "turn_ended", outcome: { kind: "failed" } },
                ]);
              }
            })();

            return {
              kind: "accepted" as const,
              seq: reqSeq,
              requestId,
              request: reqRec,
              response: resRec,
            };
          },
        } as unknown as OarSession;
      },
    });

    const fixture = await setupServerFixture({ runtimes: [stdioOnlyRuntime] });
    const clientWorkspace = createTempDir("agent-remote-stdio-ws-");
    fs.writeFileSync(path.join(clientWorkspace, "stdio-test.txt"), "hello via __mcp-remote stdio bridge\n", "utf8");

    const remote = await openRemoteAcpSession({
      host: `127.0.0.1:${fixture.sshServer.port}`,
      username: "alice",
      privateKey: fixture.alicePrivateKey,
      agentId: "stdio-mcp-agent",
      placement: "outside",
      tools: "client",
      cwd: clientWorkspace,
      configPath: path.join(fixture.rootDir, "stdio-cfg.json"),
    });

    const updates: SessionNotification[] = [];
    const clientApp = createAcpClientApp({ name: "e2e-stdio-client" }).onNotification(
      "session/update",
      ({ params }) => {
        updates.push(params);
      },
    );
    const conn = clientApp.connect(
      ndJsonStream(
        Writable.toWeb(remote.channel) as unknown as WritableStream<Uint8Array>,
        Readable.toWeb(remote.channel) as unknown as ReadableStream<Uint8Array>,
      ),
    );

    try {
      await conn.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION });
      const { sessionId } = await conn.agent.request("session/new", {
        cwd: "/nonexistent/stdio/client/cwd",
        mcpServers: [],
      });

      const promptRes = await conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "READ_VIA_STDIO" }],
      });
      expect(promptRes.stopReason).toBe("end_turn");

      expect(observedMcpArgs).toContain("__mcp-remote");
      expect(observedMcpArgs).toContain("--token-file");
      expect(observedMcpArgs).toContain("--no-oauth");
      expect((observedMcpArgs ?? []).join(" ")).not.toContain("ar_mcp_");

      const tokenFileIdx = (observedMcpArgs ?? []).indexOf("--token-file");
      const tokenFilePath = tokenFileIdx >= 0 ? observedMcpArgs?.[tokenFileIdx + 1] : undefined;
      expect(tokenFilePath).toBeTruthy();
      if (tokenFilePath && process.platform !== "win32") {
        expect(fs.statSync(tokenFilePath).mode & 0o777).toBe(0o600);
      }

      const outText = updates
        .filter((u) => u.update.sessionUpdate === "agent_message_chunk")
        .map((u) =>
          u.update.sessionUpdate === "agent_message_chunk" && u.update.content.type === "text"
            ? u.update.content.text
            : "",
        )
        .join("");
      expect(outText).toContain("hello via __mcp-remote stdio bridge");
    } finally {
      conn.close();
      await remote.close();
      await fixture.close();
    }
  });

  it("rate-limits repeated unsigned publickey probes and locks out subsequent legitimate auth", async () => {
    const fixture = await setupServerFixture({ rateLimitPoints: 3 });
    const hostPort = `127.0.0.1:${fixture.sshServer.port}`;
    const unknownKeyPair = sshUtils.generateKeyPairSync("ed25519");

    try {
      // 3 unsigned publickey probes with an unknown key for alice
      for (let i = 0; i < 3; i++) {
        await expect(
          loginToRemote({
            host: hostPort,
            username: "alice",
            privateKey: unknownKeyPair.private,
            configPath: path.join(fixture.rootDir, `probe-${i}.json`),
          }),
        ).rejects.toThrow();
      }

      // Subsequent legitimate publickey auth MUST be blocked during the lockout window
      await expect(
        loginToRemote({
          host: hostPort,
          username: "alice",
          privateKey: fixture.alicePrivateKey,
          configPath: path.join(fixture.rootDir, "alice-blocked-key.json"),
        }),
      ).rejects.toThrow();

      // Subsequent legitimate password auth for alice MUST also be blocked
      await expect(
        loginToRemote({
          host: hostPort,
          username: "alice",
          password: "AlicePassword123!",
          configPath: path.join(fixture.rootDir, "alice-blocked-pw.json"),
        }),
      ).rejects.toThrow();
    } finally {
      await fixture.close();
    }
  });

  it("runInSandbox with AbortSignal kills the sandboxed process tree before cleaning up sessionTempDir", async () => {
    const caps = probeSandboxCapabilities();
    if (!caps.canEnforceNoneNetwork) {
      return;
    }

    const ws = createTempDir("agent-remote-abort-ws-");
    const controller = new AbortController();
    const readyFile = path.join(ws, "ready.txt");
    const markerFile = path.join(ws, "should-not-be-created.txt");

    const promise = runInSandbox({
      command: `echo ready > "${readyFile}" && sleep 10 && echo leaked > "${markerFile}"`,
      workspaceRoot: ws,
      networkMode: "none",
      signal: controller.signal,
    });

    // Wait until the sandboxed process (`bwrap` + `sleep 10`) is genuinely running.
    const readyDeadline = Date.now() + 5000;
    while (!fs.existsSync(readyFile) && Date.now() < readyDeadline) {
      await Bun.sleep(20);
    }
    expect(fs.existsSync(readyFile)).toBe(true);

    const abortAt = Date.now();
    controller.abort();

    await expect(promise).rejects.toThrow(/aborted/i);
    const abortLatencyMs = Date.now() - abortAt;
    expect(abortLatencyMs).toBeLessThan(2000);
    await Bun.sleep(200);
    expect(fs.existsSync(markerFile)).toBe(false);
  });

  it("compiled dist/agent-remote __sandbox-exec runs sandbox-relay-launcher.mjs via BUN_BE_BUN=1 in empty /tmp", async () => {
    const caps = probeSandboxCapabilities();
    if (!caps.canEnforceNoneNetwork) {
      return;
    }

    const compiledBin = path.resolve(import.meta.dirname, "../dist/agent-remote");
    if (!fs.existsSync(compiledBin)) {
      return;
    }

    const emptyTmp = createTempDir("agent-remote-compiled-relay-");
    const ws = path.join(emptyTmp, "ws");
    const sessTmp = path.join(emptyTmp, "sess");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(sessTmp, { recursive: true, mode: 0o700 });

    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({ ok: true, from: "compiled-binary-relay" });
      },
    });

    const proxySocketPath = path.join(sessTmp, "proxy.sock");
    const relay = await startHostUnixRelay({
      socketPath: proxySocketPath,
      targetPort: mockServer.port!,
    });

    try {
      const launcherPath = writeSandboxRelayLauncher({
        sessionTempDir: sessTmp,
        spec: {
          proxySocketPath,
          proxySessionToken: "ar_sess_compiled_test_token",
          agentId: "codex",
          provider: "openai",
        },
      });

      const targetScript = path.join(sessTmp, "echo-env.sh");
      fs.writeFileSync(
        targetScript,
        `#!/bin/sh
echo "TOKEN=$OPENAI_API_KEY"
echo "BASE=$OPENAI_BASE_URL"
`,
        { mode: 0o755 },
      );

      const configPath = path.join(sessTmp, "sandbox-exec.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          workspaceRoot: ws,
          workingDirectory: ws,
          sessionTempDir: sessTmp,
          networkMode: "none",
          launcherPath,
          realCommand: targetScript,
        }),
        { mode: 0o600 },
      );

      const proc = Bun.spawnSync([compiledBin, "__sandbox-exec", "--config", configPath, "--"], {
        cwd: emptyTmp,
        stdout: "pipe",
        stderr: "pipe",
      });

      const stdout = proc.stdout.toString("utf8");
      const stderr = proc.stderr.toString("utf8");
      expect(proc.exitCode).toBe(0);
      expect(stderr).not.toContain("Unknown command");
      expect(stdout).toContain("TOKEN=ar_sess_compiled_test_token");
      expect(stdout).toContain("BASE=http://127.0.0.1:");
    } finally {
      await relay.close();
      mockServer.stop();
    }
  });
});
