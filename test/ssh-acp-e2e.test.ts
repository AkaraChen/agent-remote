import { afterEach, describe, expect, it } from "bun:test";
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
} from "@agentclientprotocol/sdk";
import {
  defineRuntime,
  type Event as OarEvent,
  type McpServer,
  type RawEvent,
  type Runtime,
  type Session as OarSession,
  type SessionOptions,
} from "@botiverse/oar";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import { Client as Ssh2Client, utils as sshUtils } from "ssh2";
import { createAuth } from "../src/auth/index.ts";
import { loginToRemote, openRemoteAcpSession } from "../src/client/index.ts";
import { parseOpenSshPublicKey } from "../src/contracts/ssh-key.ts";
import { openDatabase, user, userSshKeys, type DatabaseContext } from "../src/db/index.ts";
import { updateServerSettings } from "../src/db/settings.ts";
import { runCommandInsideSandboxWithRelays } from "../src/engine/sandbox-relay.ts";
import {
  createSessionProxyTokenStore,
  createStaticApiKeyProxyApp,
} from "../src/proxy/index.ts";
import { probeSandboxCapabilities } from "../src/sandbox/index.ts";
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
  onSessionCreated?: (info: {
    sessionId: string;
    options: SessionOptions;
    state: { aborted: boolean; disposed: boolean };
  }) => void;
} = {}): Runtime {
  const id = params.id ?? "test-agent";

  return defineRuntime({
    id,
    installation: async () => ({
      kind: "available" as const,
      via: "bundled" as const,
    }),
    session: async (_installation, options: SessionOptions): Promise<OarSession> => {
      const sessionId = options.resume || `native_${crypto.randomUUID()}`;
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
  onSessionCleanup?: () => void;
} = {}) {
  const rootDir = createTempDir("agent-remote-e2e-");
  const dbPath = path.join(rootDir, "test.db");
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
  const sshServer: SshGatewayServer = await startSshGatewayServer({
    db: dbCtx.db,
    host: "127.0.0.1",
    port: 0,
    dataDir,
    runtimes,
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

  it("runs Agent=outside × Tool=client over reverse SSH tunnel with Read, rejected Write, and allowed Write/Bash via ACP requestPermission", async () => {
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
        clientInfo: { name: "e2e-test", version: "1.0.0" },
      });
      expect(init.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(init.agentCapabilities?.loadSession).toBe(true);
      expect(init.agentCapabilities?.sessionCapabilities?.list).toBeDefined();

      const { sessionId } = await conn.agent.request("session/new", {
        cwd: clientWorkspace,
        mcpServers: [],
      });
      expect(sessionId).toBeTruthy();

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
      nextDecision = "allow_always";
      const allowWriteRes = await conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "WRITE:allowed.txt:created via reverse tunnel" }],
      });
      expect(allowWriteRes.stopReason).toBe("end_turn");
      expect(permissionRequests.length).toBe(2);
      expect(fs.readFileSync(path.join(clientWorkspace, "allowed.txt"), "utf8")).toBe(
        "created via reverse tunnel",
      );

      // 4. Second Write should skip permission prompt thanks to allow_always memory
      const secondWriteRes = await conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "WRITE:allowed2.txt:second write" }],
      });
      expect(secondWriteRes.stopReason).toBe("end_turn");
      expect(permissionRequests.length).toBe(2);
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
      expect(permissionRequests.length).toBe(3);
      expect(permissionRequests[2]?.toolCall.name).toBe("Bash");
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

    const fixture = await setupServerFixture();
    const clientWorkspace = createTempDir("agent-remote-inside-ws-");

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

    try {
      // 1. Without static API key, --placement inside MUST be rejected
      await expect(
        openRemoteAcpSession({
          host: `127.0.0.1:${fixture.sshServer.port}`,
          username: "alice",
          privateKey: fixture.alicePrivateKey,
          agentId: "test-agent",
          placement: "inside",
          tools: "sandbox",
          cwd: clientWorkspace,
          configPath: path.join(fixture.rootDir, "inside-cfg.json"),
        }),
      ).rejects.toThrow();

      // 2. Configure static API key for test-agent pointing at mockUpstream
      updateServerSettings(fixture.dbCtx.db, {
        agentApiConfigs: {
          "test-agent": {
            provider: "openai",
            baseUrl: `http://127.0.0.1:${mockUpstream.port}`,
            apiKey: "sk-real-secret-key-9999",
          },
        },
      });

      const remote = await openRemoteAcpSession({
        host: `127.0.0.1:${fixture.sshServer.port}`,
        username: "alice",
        privateKey: fixture.alicePrivateKey,
        agentId: "test-agent",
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

  it("persists session/list & session/load replay, enforces cross-user isolation, and cleans up fail-fast on disconnect", async () => {
    const createdStates: Array<{ aborted: boolean; disposed: boolean }> = [];
    let cleanupCount = 0;

    const runtime = createDeterministicTestRuntime({
      onSessionCreated: ({ state }) => {
        createdStates.push(state);
      },
    });

    const fixture = await setupServerFixture({
      runtimes: [runtime],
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
        expect(listRes.sessions.length).toBe(1);
        expect(listRes.sessions[0]?.sessionId).toBe(aliceSessionId);
        expect(listRes.sessions[0]?.title).toContain("Remember this conversation");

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
      } finally {
        c2.close();
        await aliceConn2.close();
      }

      // 3. Bob connects: CANNOT list or load Alice's session (cross-user isolation)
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

        await expect(
          cBob.agent.request("session/load", {
            sessionId: aliceSessionId,
            cwd: clientWorkspace,
            mcpServers: [],
          }),
        ).rejects.toThrow();
      } finally {
        cBob.close();
        await bobConn.close();
      }
    } finally {
      await fixture.close();
    }
  });
});
