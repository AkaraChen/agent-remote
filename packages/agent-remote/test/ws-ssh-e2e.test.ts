import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  client as createAcpClientApp,
  ndJsonStream,
  PROTOCOL_VERSION,
  type RequestPermissionResponse,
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
import { Client as Ssh2Client } from "ssh2";
import { buildAcpcConnectSnippets } from "../src/agents/index.ts";
import { createAuth } from "../src/auth/index.ts";
import {
  fetchRemoteAgents,
  loginToRemote,
  openRemoteAcpSession,
  openWsSshStream,
  parseHostPort,
  parseRemoteEndpoint,
  readClientConfig,
} from "../src/client/index.ts";
import { openDatabase, type DatabaseContext } from "../src/db/index.ts";
import {
  createSessionProxyTokenStore,
  createStaticApiKeyProxyApp,
} from "../src/proxy/index.ts";
import { probeSandboxCapabilities, runInSandbox } from "../src/sandbox/index.ts";
import {
  WS_SSH_MAX_FRAME_BYTES,
  createBunWsSshBridge,
  startSshGatewayServer,
  type SshGatewayServer,
  type WsSshSocketData,
} from "../src/ssh/index.ts";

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
  const mcpClient = new McpClient({ name: "ws-ssh-test-runtime", version: "1.0.0" });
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

function createWsTestRuntime(id = "ws-test-agent"): Runtime {
  return defineRuntime({
    id,
    installation: async () => ({
      kind: "available" as const,
      via: "bundled" as const,
    }),
    session: async (_installation, options: SessionOptions): Promise<OarSession> => {
      const sessionId = options.resume || `ws_native_${crypto.randomUUID()}`;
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
          body: { type: "test", native: null, events },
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
          seq,
          requestId: "req",
        }),
        steerOrQueue: async () => {
          throw new Error("not implemented");
        },
        deliver: async () => {
          throw new Error("not implemented");
        },
        abort: async () => {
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
          return {
            kind: "accepted" as const,
            seq: reqSeq,
            requestId,
            request: reqRec,
            response: resRec,
          };
        },
        dispose: async () => {},
        prompt: async (input: string) => {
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
            body: { kind: "prompt", input },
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
              if (input.startsWith("LARGE_WRITE:")) {
                const payload = input.slice("LARGE_WRITE:".length);
                if (!httpMcp) throw new Error("Expected HTTP workspace MCP server");
                const writeRes = await callHttpMcpTool(httpMcp, "Write", {
                  path: "large-ws-payload.txt",
                  content: payload,
                });
                const lines = payload.split("\n");
                let totalReadBytes = 0;
                let firstChunk = "";
                let lastChunk = "";
                let anyReadError = false;
                for (let offset = 1; offset <= lines.length; offset += 100) {
                  const readRes = await callHttpMcpTool(httpMcp, "Read", {
                    path: "large-ws-payload.txt",
                    offset,
                    limit: 100,
                  });
                  if (readRes.isError) anyReadError = true;
                  totalReadBytes += Buffer.byteLength(readRes.text, "utf8");
                  if (offset === 1) firstChunk = readRes.text;
                  lastChunk = readRes.text;
                }
                const text = JSON.stringify({
                  writeError: writeRes.isError,
                  readError: anyReadError,
                  readLength: totalReadBytes,
                  startsWithMarker: firstChunk.includes("START_MARKER_"),
                  endsWithMarker: lastChunk.includes("_END_MARKER"),
                });
                emitFrame([
                  { kind: "text_delta", text },
                  { kind: "turn_ended", outcome: { kind: "completed" } },
                ]);
                return;
              }

              if (input === "SANDBOX_ECHO") {
                const cwd = options.cwd ?? process.cwd();
                const res = await runInSandbox({
                  command: "echo sandbox-ws-ok && pwd",
                  workspaceRoot: cwd,
                  networkMode: "none",
                  timeoutMs: 15_000,
                });
                emitFrame([
                  {
                    kind: "text_delta",
                    text: JSON.stringify({
                      exitCode: res.exitCode,
                      stdout: res.stdout.trim(),
                      stderr: res.stderr.trim(),
                    }),
                  },
                  { kind: "turn_ended", outcome: { kind: "completed" } },
                ]);
                return;
              }

              emitFrame([
                { kind: "text_delta", text: `echo:${input}` },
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
}

async function setupUser(dbCtx: DatabaseContext, username: string, password: string) {
  const auth = createAuth({
    db: dbCtx.db,
    baseURL: "http://127.0.0.1:3000",
    trustedOrigins: ["http://127.0.0.1:3000"],
  });
  await auth.api.createUser({
    body: {
      name: username,
      email: `${username}@example.com`,
      password,
      role: "user",
      data: { username, displayUsername: username, disabledAgents: "[]" },
    },
  });
}

describe("SSH-over-WebSocket (/api/ws-ssh) E2E", () => {
  it("parses ws:// and wss:// endpoints with canonical keys and preserves ws(s):// in snippets", () => {
    const wsDefault = parseRemoteEndpoint("ws://127.0.0.1:3000");
    expect(wsDefault.transport).toBe("ws");
    expect(wsDefault.port).toBe(3000);
    expect(wsDefault.canonical).toBe("ws://127.0.0.1:3000/api/ws-ssh");

    const wssDefault = parseHostPort("wss://Gateway.Example.com");
    expect(wssDefault.transport).toBe("ws");
    expect(wssDefault.port).toBe(443);
    expect(wssDefault.canonical).toBe("wss://gateway.example.com/api/ws-ssh");

    const customPath = parseRemoteEndpoint("ws://127.0.0.1:8080/custom-ws");
    expect(customPath.canonical).toBe("ws://127.0.0.1:8080/custom-ws");

    const snippets = buildAcpcConnectSnippets({
      publicSshHost: "wss://gateway.example.com/api/ws-ssh",
      username: "alice",
      effectiveAgents: [
        {
          id: "claude",
          name: "Claude Code",
          via: "executable",
          version: "1.0.0",
          agentPlacement: ["outside"],
        },
      ],
    });
    expect(snippets.publicSshHost).toBe("wss://gateway.example.com/api/ws-ssh");
    expect(snippets.agents[0]!.addCommand).toContain(
      "--host wss://gateway.example.com/api/ws-ssh",
    );
    expect(snippets.agents[0]!.addCommand).not.toContain(":2222");
  });

  it("completes login, remote-agents, >300KiB Agent=outside×Tool=client MCP roundtrip (<=64KiB frames), and Agent=inside×Tool=sandbox MXC execution over ws://127.0.0.1:<webPort>", async () => {
    const dbDir = createTempDir("ws-ssh-db-");
    const dataDir = createTempDir("ws-ssh-data-");
    const clientWorkDir = createTempDir("ws-ssh-client-");
    const configPath = path.join(createTempDir("ws-ssh-cfg-"), "config.json");

    const dbCtx = openDatabase(path.join(dbDir, "test.db"));
    await setupUser(dbCtx, "alice", "SuperSecret123!");

    const testRuntime = createWsTestRuntime("ws-test-agent");
    const proxyTokenStore = createSessionProxyTokenStore();
    const proxyServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createStaticApiKeyProxyApp({ store: proxyTokenStore }).fetch,
    });
    let sshServer: SshGatewayServer | null = null;
    let webServer: Bun.Server<WsSshSocketData> | null = null;

    const observedServerFrameSizes: number[] = [];

    try {
      sshServer = await startSshGatewayServer({
        db: dbCtx.db,
        host: "127.0.0.1",
        port: 0,
        dataDir,
        runtimes: [testRuntime],
        resolveHostApiKey: () => ({
          provider: "anthropic",
          apiKey: "sk-test-static-key",
          upstreamBaseUrl: "https://api.anthropic.com",
          source: "test",
        }),
        proxyServerPort: proxyServer.port,
        proxyTokenStore,
      });

      const baseBridge = createBunWsSshBridge({ sshServer });
      webServer = Bun.serve<WsSshSocketData>({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req, server) {
          const res = baseBridge.tryUpgrade(req, server);
          if (res !== false) return res;
          return new Response("Not Found", { status: 404 });
        },
        websocket: {
          ...baseBridge.websocket,
          message(ws, message) {
            const byteLen =
              typeof message === "string"
                ? Buffer.byteLength(message)
                : message.byteLength;
            observedServerFrameSizes.push(byteLen);
            baseBridge.websocket.message?.(ws, message);
          },
        },
      });

      const rawWsHost = `ws://127.0.0.1:${webServer.port}`;
      const expectedCanonical = `ws://127.0.0.1:${webServer.port}/api/ws-ssh`;

      // 1. loginToRemote with auto /api/ws-ssh suffix
      const loginRes = await loginToRemote({
        host: rawWsHost,
        username: "alice",
        password: "SuperSecret123!",
        configPath,
      });
      expect(loginRes.host).toBe(expectedCanonical);
      expect(loginRes.hostKeyFingerprint).toBe(sshServer.hostKeyFingerprint);

      const savedCfg = readClientConfig(configPath);
      expect(savedCfg.hosts[expectedCanonical]?.username).toBe("alice");

      // 2. fetchRemoteAgents (remote-agents --json)
      const remoteAgents = await fetchRemoteAgents({
        host: rawWsHost,
        configPath,
      });
      expect(remoteAgents.host).toBe(expectedCanonical);
      expect(remoteAgents.agents.map((a) => a.id)).toContain("ws-test-agent");

      // 3. Agent=outside × Tool=client with >300 KiB reverse MCP file read/write
      const session = await openRemoteAcpSession({
        host: rawWsHost,
        username: "alice",
        agentId: "ws-test-agent",
        placement: "outside",
        tools: "client",
        cwd: clientWorkDir,
        configPath,
      });

      try {
        const receivedText: string[] = [];
        const clientApp = createAcpClientApp({ name: "ws-ssh-e2e" })
          .onNotification("session/update", ({ params }) => {
            const u = params.update;
            if (
              u.sessionUpdate === "agent_message_chunk" &&
              u.content.type === "text"
            ) {
              receivedText.push(u.content.text);
            }
          })
          .onRequest(
            "session/request_permission",
            (): RequestPermissionResponse => ({
              outcome: { outcome: "selected", optionId: "allow_once" },
            }),
          );

        const webWritable = Writable.toWeb(
          session.channel,
        ) as unknown as WritableStream<Uint8Array>;
        const webReadable = Readable.toWeb(
          session.channel,
        ) as unknown as ReadableStream<Uint8Array>;
        const conn = clientApp.connect(ndJsonStream(webWritable, webReadable));

        await conn.agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "ws-ssh-e2e", version: "1.0.0" },
        });
        const newSession = await conn.agent.request("session/new", {
          cwd: clientWorkDir,
          mcpServers: [],
        });

        const largeLines: string[] = ["START_MARKER_LINE"];
        for (let i = 0; i < 360; i++) {
          largeLines.push(`line-${String(i).padStart(4, "0")}-${"A".repeat(900)}`);
        }
        largeLines.push("LINE_END_MARKER");
        const largePayload = largeLines.join("\n");
        expect(Buffer.byteLength(largePayload, "utf8")).toBeGreaterThan(300 * 1024);
        const promptRes = await conn.agent.request("session/prompt", {
          sessionId: newSession.sessionId,
          prompt: [{ type: "text", text: `LARGE_WRITE:${largePayload}` }],
        });
        expect(promptRes.stopReason).toBe("end_turn");

        const resultJson = JSON.parse(receivedText.join("")) as {
          writeError: boolean;
          readError: boolean;
          readLength: number;
          startsWithMarker: boolean;
          endsWithMarker: boolean;
        };
        expect(resultJson.writeError).toBe(false);
        expect(resultJson.readError).toBe(false);
        expect(resultJson.readLength).toBeGreaterThan(300 * 1024);
        expect(resultJson.startsWithMarker).toBe(true);
        expect(resultJson.endsWithMarker).toBe(true);

        const onDisk = fs.readFileSync(
          path.join(clientWorkDir, "large-ws-payload.txt"),
          "utf8",
        );
        expect(onDisk.length).toBe(largePayload.length);
        expect(onDisk).toBe(largePayload);

        // Strictly verify EVERY received WebSocket frame <= 64 KiB
        expect(observedServerFrameSizes.length).toBeGreaterThan(0);
        const maxObservedFrame = Math.max(...observedServerFrameSizes);
        expect(maxObservedFrame).toBeLessThanOrEqual(WS_SSH_MAX_FRAME_BYTES);
      } finally {
        await session.close();
      }

      // 4. Agent=inside × Tool=sandbox MXC sandbox execution over WS-SSH
      const sandboxCaps = probeSandboxCapabilities();
      if (sandboxCaps.canEnforceNoneNetwork) {
        const sandboxSession = await openRemoteAcpSession({
          host: rawWsHost,
          username: "alice",
          agentId: "ws-test-agent",
          placement: "inside",
          tools: "sandbox",
          cwd: clientWorkDir,
          configPath,
        });
        try {
          const sbText: string[] = [];
          const clientApp = createAcpClientApp({ name: "ws-ssh-sandbox-e2e" })
            .onNotification("session/update", ({ params }) => {
              const u = params.update;
              if (
                u.sessionUpdate === "agent_message_chunk" &&
                u.content.type === "text"
              ) {
                sbText.push(u.content.text);
              }
            })
            .onRequest(
              "session/request_permission",
              (): RequestPermissionResponse => ({
                outcome: { outcome: "selected", optionId: "allow_once" },
              }),
            );
          const webWritable = Writable.toWeb(
            sandboxSession.channel,
          ) as unknown as WritableStream<Uint8Array>;
          const webReadable = Readable.toWeb(
            sandboxSession.channel,
          ) as unknown as ReadableStream<Uint8Array>;
          const conn = clientApp.connect(ndJsonStream(webWritable, webReadable));

          await conn.agent.request("initialize", {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "ws-ssh-sandbox-e2e", version: "1.0.0" },
          });
          const newSession = await conn.agent.request("session/new", {
            cwd: clientWorkDir,
            mcpServers: [],
          });
          const promptRes = await conn.agent.request("session/prompt", {
            sessionId: newSession.sessionId,
            prompt: [{ type: "text", text: "SANDBOX_ECHO" }],
          });
          expect(promptRes.stopReason).toBe("end_turn");
          const parsed = JSON.parse(sbText.join("")) as {
            exitCode: number;
            stdout: string;
          };
          expect(parsed.exitCode).toBe(0);
          expect(parsed.stdout).toContain("sandbox-ws-ok");
        } finally {
          await sandboxSession.close();
        }
      }
    } finally {
      webServer?.stop(true);
      await sshServer?.close();
      proxyServer.stop(true);
      dbCtx.close();
    }
  }, 30_000);

  it("connects to simulated ds-harness-remote LoopbackPreview ws://dsh-<48hex>.localhost:<port>/api/ws-ssh with strict Host header and no Origin", async () => {
    const dbDir = createTempDir("ws-preview-db-");
    const dataDir = createTempDir("ws-preview-data-");
    const configPath = path.join(createTempDir("ws-preview-cfg-"), "config.json");

    const dbCtx = openDatabase(path.join(dbDir, "test.db"));
    await setupUser(dbCtx, "bob", "PreviewPass123!");

    let sshServer: SshGatewayServer | null = null;
    let previewServer: Bun.Server<WsSshSocketData> | null = null;

    const previewSubdomain = `dsh-${"a1b2c3d4e5f6".repeat(4)}.localhost`;
    let observedHostHeader: string | null = null;
    let observedOriginHeader: string | null = "UNSET";

    try {
      sshServer = await startSshGatewayServer({
        db: dbCtx.db,
        host: "127.0.0.1",
        port: 0,
        dataDir,
        runtimes: [createWsTestRuntime("preview-agent")],
      });

      const bridge = createBunWsSshBridge({ sshServer });

      previewServer = Bun.serve<WsSshSocketData>({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req, server) {
          observedHostHeader = req.headers.get("host");
          observedOriginHeader = req.headers.get("origin");
          const expectedHost = `${previewSubdomain}:${server.port}`;
          if (observedHostHeader !== expectedHost) {
            return new Response(`Forbidden Host: ${observedHostHeader}`, { status: 403 });
          }
          if (observedOriginHeader !== null) {
            return new Response(`Forbidden Origin: ${observedOriginHeader}`, {
              status: 403,
            });
          }
          const res = bridge.tryUpgrade(req, server);
          if (res !== false) return res;
          return new Response("Not Found", { status: 404 });
        },
        websocket: bridge.websocket,
      });

      const previewUrl = `ws://${previewSubdomain}:${previewServer.port}/api/ws-ssh`;
      const loginRes = await loginToRemote({
        host: previewUrl,
        username: "bob",
        password: "PreviewPass123!",
        configPath,
      });

      expect(loginRes.host).toBe(previewUrl);
      expect(observedHostHeader ?? "").toBe(`${previewSubdomain}:${previewServer.port}`);
      expect(observedOriginHeader).toBeNull();

      const agentsRes = await fetchRemoteAgents({
        host: previewUrl,
        configPath,
      });
      expect(agentsRes.agents.map((a) => a.id)).toContain("preview-agent");
    } finally {
      previewServer?.stop(true);
      await sshServer?.close();
      dbCtx.close();
    }
  }, 15_000);

  it("enforces real client IP brute-force rate limiting and blocking on /api/ws-ssh", async () => {
    const dbDir = createTempDir("ws-ratelimit-db-");
    const dataDir = createTempDir("ws-ratelimit-data-");

    const dbCtx = openDatabase(path.join(dbDir, "test.db"));
    await setupUser(dbCtx, "charlie", "RightPass123!");

    let sshServer: SshGatewayServer | null = null;
    let webServer: Bun.Server<WsSshSocketData> | null = null;

    const attemptSshOverWs = async (
      url: string,
      clientIp: string,
      password: string,
    ): Promise<boolean> => {
      const wsStream = await openWsSshStream(url, {
        headers: { "X-Forwarded-For": clientIp },
      });
      const sshClient = new Ssh2Client();
      try {
        await new Promise<void>((resolve, reject) => {
          sshClient.once("ready", () => resolve());
          sshClient.once("error", reject);
          sshClient.connect({
            sock: wsStream,
            username: "charlie",
            password,
            hostVerifier: () => true,
            readyTimeout: 5_000,
          });
        });
        return true;
      } catch {
        return false;
      } finally {
        sshClient.end();
        sshClient.destroy();
        if (!wsStream.destroyed) wsStream.destroy();
      }
    };

    try {
      sshServer = await startSshGatewayServer({
        db: dbCtx.db,
        host: "127.0.0.1",
        port: 0,
        dataDir,
        rateLimit: {
          points: 2,
          ipPoints: 4,
          durationSeconds: 60,
          blockDurationSeconds: 60,
        },
      });

      const bridge = createBunWsSshBridge({
        sshServer,
        trustProxy: true,
      });

      webServer = Bun.serve<WsSshSocketData>({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req, server) {
          const res = bridge.tryUpgrade(req, server);
          if (res !== false) return res;
          return new Response("Not Found", { status: 404 });
        },
        websocket: bridge.websocket,
      });

      const wsUrl = `ws://127.0.0.1:${webServer.port}/api/ws-ssh`;

      // 2 failed attempts from attacker IP 203.0.113.42
      expect(await attemptSshOverWs(wsUrl, "203.0.113.42", "WrongPass1")).toBe(false);
      expect(await attemptSshOverWs(wsUrl, "203.0.113.42", "WrongPass2")).toBe(false);

      // 3rd attempt from SAME IP is blocked even with the CORRECT password!
      expect(await attemptSshOverWs(wsUrl, "203.0.113.42", "RightPass123!")).toBe(false);

      // Different legitimate IP 198.51.100.7 is NOT blocked and succeeds!
      expect(await attemptSshOverWs(wsUrl, "198.51.100.7", "RightPass123!")).toBe(true);
    } finally {
      webServer?.stop(true);
      await sshServer?.close();
      dbCtx.close();
    }
  }, 15_000);
});
