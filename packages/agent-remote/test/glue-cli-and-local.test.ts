import { afterEach, describe, expect, it } from "bun:test";
import { spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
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
import { startLocalAcpSession } from "../src/acp/local.ts";
import type { RawAgentProbeResult } from "../src/agents/index.ts";
import { createAuth } from "../src/auth/index.ts";
import { openDatabase, user, type DatabaseContext } from "../src/db/index.ts";
import { probeSandboxCapabilities } from "../src/sandbox/index.ts";
import { startSshGatewayServer, type SshGatewayServer } from "../src/ssh/index.ts";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");
const CLI_ENTRY = path.join(PACKAGE_ROOT, "src", "cli", "index.ts");

const tempDirs: string[] = [];
const openDbs: DatabaseContext[] = [];
const openServers: SshGatewayServer[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()?.close().catch(() => {});
  }
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createDuplexPair(): {
  clientStream: { readable: Readable; writable: Writable };
  serverStream: { readable: Readable; writable: Writable };
} {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  return {
    clientStream: { readable: serverToClient, writable: clientToServer },
    serverStream: { readable: clientToServer, writable: serverToClient },
  };
}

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
  const mcpClient = new McpClient({ name: "local-test-runtime", version: "1.0.0" });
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

describe("Glue CLI JSON probes & SSH acp-agents", () => {
  it("runs `agent-remote agents --json` and outputs a single clean JSON line with agents & sandbox", () => {
    const proc = Bun.spawnSync([process.execPath, CLI_ENTRY, "agents", "--json"], {
      cwd: PACKAGE_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const stdout = proc.stdout.toString("utf8").trim();
    expect(stdout.split("\n").length).toBe(1);

    const parsed = JSON.parse(stdout) as {
      agents: Array<{
        id: string;
        name: string;
        installed: boolean;
        hasStaticApiKey: boolean;
        agentPlacement: string[];
      }>;
      sandbox: {
        platform: string;
        canEnforceNoneNetwork: boolean;
        backends: unknown[];
      };
    };

    expect(Array.isArray(parsed.agents)).toBe(true);
    expect(parsed.agents.length).toBeGreaterThan(0);
    expect(typeof parsed.agents[0]?.id).toBe("string");
    expect(Array.isArray(parsed.agents[0]?.agentPlacement)).toBe(true);
    expect(parsed.sandbox.platform).toBe(process.platform);
    expect(typeof parsed.sandbox.canEnforceNoneNetwork).toBe("boolean");
  }, 30_000);

  it("supports SSH `acp-agents`, `remote-agents --json` (TOFU, fingerprint mismatch, disabledAgents filter), and non-interactive `login --password-stdin --json`", async () => {
    const workDir = createTempDir("ar-remote-agents-");
    const dbCtx = openDatabase(path.join(workDir, "server.db"));
    openDbs.push(dbCtx);

    const auth = createAuth({
      db: dbCtx.db,
      baseURL: "http://127.0.0.1:3999",
    });

    const alicePassword = "AliceProbePassword123!";
    await auth.api.createUser({
      body: {
        email: "alice@example.com",
        name: "Alice",
        password: alicePassword,
        role: "user",
        data: {
          username: "alice",
          displayUsername: "alice",
          disabledAgents: JSON.stringify(["codex"]),
        },
      },
    });
    // Ensure disabledAgents is persisted in SQLite.
    dbCtx.db
      .update(user)
      .set({ disabledAgents: JSON.stringify(["codex"]) })
      .where(eq(user.username, "alice"))
      .run();

    const deterministicAgents: RawAgentProbeResult[] = [
      {
        id: "claude",
        name: "Claude Code",
        installed: true,
        installationKind: "available",
        via: "executable",
        command: "/usr/local/bin/claude",
        version: "2.1.0",
        reason: null,
      },
      {
        id: "codex",
        name: "Codex",
        installed: true,
        installationKind: "available",
        via: "executable",
        command: "/usr/local/bin/codex",
        version: "1.4.0",
        reason: null,
      },
    ];

    const sshServer = await startSshGatewayServer({
      db: dbCtx.db,
      host: "127.0.0.1",
      port: 0,
      dataDir: path.join(workDir, "data"),
      probeAgents: async () => deterministicAgents,
      resolveHostApiKey: (agentId) =>
        agentId === "claude"
          ? {
              provider: "anthropic",
              apiKey: "sk-ant-static-test",
              upstreamBaseUrl: "https://api.anthropic.com",
              source: "test",
            }
          : null,
    });
    openServers.push(sshServer);

    const hostArg = `127.0.0.1:${sshServer.port}`;
    const clientHome = createTempDir("ar-client-home-");
    const clientEnv = { ...process.env, HOME: clientHome };

    const runCli = async (
      cliArgs: string[],
      stdinText?: string,
    ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
      const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...cliArgs], {
        cwd: PACKAGE_ROOT,
        env: clientEnv,
        stdin: stdinText !== undefined ? new Response(stdinText) : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    };

    // 1. Wrong --fingerprint must fail non-0 without blocking stdin
    const wrongFpProc = await runCli(
      [
        "remote-agents",
        "--host",
        hostArg,
        "--user",
        "alice",
        "--password-stdin",
        "--fingerprint",
        "SHA256:definitely-wrong-fingerprint",
        "--json",
      ],
      `${alicePassword}\n`,
    );
    expect(wrongFpProc.exitCode).not.toBe(0);
    expect(wrongFpProc.stderr).toContain("SSH host key mismatch");

    // 2. --accept-tofu + --password-stdin + --json succeeds and filters disabled codex
    const okProbeProc = await runCli(
      [
        "remote-agents",
        "--host",
        hostArg,
        "--user",
        "alice",
        "--password-stdin",
        "--accept-tofu",
        "--json",
      ],
      `${alicePassword}\n`,
    );
    if (okProbeProc.exitCode !== 0) {
      throw new Error(`remote-agents failed: ${okProbeProc.stderr}`);
    }
    const probeJsonLine = okProbeProc.stdout.trim();
    expect(probeJsonLine.split("\n").length).toBe(1);
    const probeResult = JSON.parse(probeJsonLine) as {
      host: string;
      username: string;
      hostKeyFingerprint: string;
      agents: Array<{ id: string; agentPlacement: string[] }>;
    };
    expect(probeResult.host).toBe(hostArg);
    expect(probeResult.username).toBe("alice");
    expect(probeResult.hostKeyFingerprint).toBe(sshServer.hostKeyFingerprint);
    expect(probeResult.agents.map((a) => a.id)).toEqual(["claude"]);
    expect(probeResult.agents[0]?.agentPlacement).toEqual(["outside", "inside"]);

    // 3. Non-interactive `login --password-stdin --fingerprint <wrong> --json` fails non-0
    const badLoginProc = await runCli(
      [
        "login",
        "--host",
        hostArg,
        "--user",
        "alice",
        "--password-stdin",
        "--fingerprint",
        "SHA256:bad-fp",
        "--json",
      ],
      `${alicePassword}\n`,
    );
    expect(badLoginProc.exitCode).not.toBe(0);
    expect(badLoginProc.stderr).toContain("SSH host key mismatch");

    // 4. Non-interactive `login --password-stdin --fingerprint <correct> --json` succeeds and saves profile
    const loginProc = await runCli(
      [
        "login",
        "--host",
        hostArg,
        "--user",
        "alice",
        "--password-stdin",
        "--fingerprint",
        sshServer.hostKeyFingerprint,
        "--json",
      ],
      `${alicePassword}\n`,
    );
    expect(loginProc.exitCode).toBe(0);
    const loginJson = JSON.parse(loginProc.stdout.trim()) as {
      host: string;
      username: string;
      hostKeyFingerprint: string;
      configPath: string;
    };
    expect(loginJson.host).toBe(hostArg);
    expect(loginJson.username).toBe("alice");
    expect(loginJson.hostKeyFingerprint).toBe(sshServer.hostKeyFingerprint);

    // 5. Saved credentials allow `remote-agents --host <host> --json` without re-supplying user/password
    const savedProbeProc = await runCli(["remote-agents", "--host", hostArg, "--json"]);
    expect(savedProbeProc.exitCode).toBe(0);
    const savedParsed = JSON.parse(savedProbeProc.stdout.trim()) as {
      username: string;
      agents: Array<{ id: string }>;
    };
    expect(savedParsed.username).toBe("alice");
    expect(savedParsed.agents.map((a) => a.id)).toEqual(["claude"]);
  }, 30_000);
});

describe("`agent-remote local` direct stdio ACP v1", () => {
  it("completes initialize -> session/new -> session/prompt in outside mode with in-process MCP + permission prompt, and rejects $HOME in session/new while allowing initialize probe", async () => {
    const workspaceDir = createTempDir("ar-local-ws-");
    const dataDir = createTempDir("ar-local-data-");

    const localTestRuntime: Runtime = defineRuntime({
      id: "local-outside",
      installation: async () => ({
        kind: "available" as const,
        via: "bundled" as const,
      }),
      session: async (_inst, options: SessionOptions): Promise<OarSession> => {
        const sessionId = `local_${crypto.randomUUID()}`;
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
          (m): m is Extract<McpServer, { type: "http" }> =>
            "type" in m && m.type === "http",
        );

        const session = {
          id: sessionId,
          placement: "in_process" as const,
          capabilities: {
            queue: { durable: false },
            attribution: "none" as const,
            images: false,
          },
          events(cb: (e: OarEvent) => void) {
            eventObservers.add(cb);
            return () => {
              eventObservers.delete(cb);
            };
          },
          rawEvents(cb: (r: RawEvent) => void) {
            rawObservers.add(cb);
            return () => {
              rawObservers.delete(cb);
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
          abort: async () => ({
            kind: "accepted" as const,
            seq: seq++,
            requestId: `abort_${seq}`,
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
              body: {
                kind: "prompt",
                input,
                ...(promptOpts?.inputId ? { inputId: promptOpts.inputId } : {}),
              },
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
                let reply = `echo:${input}`;
                if (httpMcp) {
                  const res = await callHttpMcpTool(httpMcp, "Write", {
                    path: "local-out.txt",
                    content: `prompt:${input}`,
                  });
                  reply = res.text;
                }
                emitFrame([
                  { kind: "text_delta", text: reply },
                  { kind: "turn_ended", outcome: { kind: "completed" } },
                ]);
              } catch (err) {
                emitFrame([
                  {
                    kind: "turn_ended",
                    outcome: {
                      kind: "failed",
                      reason: err instanceof Error ? err.message : String(err),
                    },
                  },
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
        };
        return session as unknown as OarSession;
      },
    });

    const probeFn = async (): Promise<RawAgentProbeResult[]> => [
      {
        id: "local-outside",
        name: "Local Outside",
        installed: true,
        installationKind: "available",
        via: "bundled",
        command: null,
        version: "1.0.0",
        reason: null,
      },
    ];

    // Explicit --cwd $HOME must fail fast on startup unless --allow-home
    const { serverStream: failStream } = createDuplexPair();
    await expect(
      startLocalAcpSession({
        channel: failStream,
        agentId: "local-outside",
        placement: "outside",
        tools: "client",
        cwd: os.homedir(),
        dataDir,
        runtimes: [localTestRuntime],
        probeAgents: probeFn,
      }),
    ).rejects.toThrow("Refusing to start client workspace tools");

    // Without explicit --cwd, startup & initialize probe MUST succeed even without a safe cwd yet
    const { clientStream, serverStream } = createDuplexPair();
    const localSession = await startLocalAcpSession({
      channel: serverStream,
      agentId: "local-outside",
      placement: "outside",
      tools: "client",
      dataDir,
      runtimes: [localTestRuntime],
      probeAgents: probeFn,
    });

    const receivedUpdates: SessionNotification[] = [];
    const permissionRequests: RequestPermissionRequest[] = [];

    const acpStream = ndJsonStream(
      Writable.toWeb(clientStream.writable) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(clientStream.readable) as unknown as ReadableStream<Uint8Array>,
    );
    const acpClient = createAcpClientApp({ name: "local-test-client" })
      .onNotification("session/update", ({ params }) => {
        receivedUpdates.push(params);
      })
      .onRequest(
        "session/request_permission",
        async ({ params }): Promise<RequestPermissionResponse> => {
          permissionRequests.push(params);
          return {
            outcome: {
              outcome: "selected",
              optionId: "allow_once",
            },
          };
        },
      )
      .connect(acpStream);

    try {
      const initRes = await acpClient.agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "local-test-client", version: "1.0.0" },
        clientCapabilities: {},
      });
      expect(initRes.protocolVersion).toBe(PROTOCOL_VERSION);

      // session/new with $HOME MUST still be rejected!
      await expect(
        acpClient.agent.request("session/new", {
          cwd: os.homedir(),
          mcpServers: [],
        }),
      ).rejects.toThrow();

      // session/new with safe project workspace succeeds
      const newRes = await acpClient.agent.request("session/new", {
        cwd: workspaceDir,
        mcpServers: [],
      });
      expect(typeof newRes.sessionId).toBe("string");

      const promptRes = await acpClient.agent.request("session/prompt", {
        sessionId: newRes.sessionId,
        prompt: [{ type: "text", text: "hello local acp" }],
      });
      expect(promptRes.stopReason).toBe("end_turn");
      expect(permissionRequests.length).toBe(1);
      expect(permissionRequests[0]?.toolCall.name).toBe("Write");
      expect(fs.readFileSync(path.join(workspaceDir, "local-out.txt"), "utf8")).toBe(
        "prompt:hello local acp",
      );
      expect(
        receivedUpdates.some(
          (u) =>
            u.update.sessionUpdate === "agent_message_chunk" &&
            u.update.content.type === "text" &&
            u.update.content.text.includes("Wrote"),
        ),
      ).toBe(true);
    } finally {
      await localSession.close();
    }
  });

  it("runs `agent-remote local --placement inside` in real Linux bubblewrap with in-process StaticApiKeyProxy UDS relay", async () => {
    const caps = probeSandboxCapabilities();
    if (!caps.canEnforceNoneNetwork) {
      console.warn("[test] Skipping local inside bubblewrap test: MXC none-network backend unavailable");
      return;
    }

    const realSecretKey = "sk-local-inside-secret-9999";
    const receivedAuthHeaders: string[] = [];
    const mockUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        receivedAuthHeaders.push(req.headers.get("authorization") ?? "");
        return Response.json({ ok: true, model: "local-inside-ok" });
      },
    });

    const workspaceDir = createTempDir("ar-local-inside-ws-");
    const dataDir = createTempDir("ar-local-inside-data-");
    const binDir = createTempDir("ar-local-inside-bin-");

    const agentScriptPath = path.join(binDir, "local-inside-agent.mjs");
    const agentBinPath = path.join(binDir, "local-inside-agent");

    fs.writeFileSync(
      agentScriptPath,
      `import * as fs from "node:fs";
const mcpUrl = process.argv[2];
const mcpToken = process.argv[3];
const hasRealKeyInEnv = Object.values(process.env).some((v) => typeof v === "string" && v.includes(${JSON.stringify(realSecretKey)}));

const llmResp = await fetch(\`\${process.env.OPENAI_BASE_URL}/v1/chat/completions\`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: \`Bearer \${process.env.OPENAI_API_KEY}\`,
  },
  body: JSON.stringify({ model: "local-inside", messages: [] }),
});
const llmBody = await llmResp.json();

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
      clientInfo: { name: "local-inside-exec", version: "1.0.0" },
    },
  }),
});
const mcpSessionId = mcpInit.headers.get("mcp-session-id");
const writeHeaders = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  authorization: \`Bearer \${mcpToken}\`,
};
if (mcpSessionId) writeHeaders["mcp-session-id"] = mcpSessionId;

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
        path: "inside-local.txt",
        content: "written-from-local-inside-sandbox",
      },
    },
  }),
});
const mcpWriteText = await mcpWriteResp.text();

console.log(JSON.stringify({
  hasRealKeyInEnv,
  apiKeyPrefix: process.env.OPENAI_API_KEY?.slice(0, 8),
  llmStatus: llmResp.status,
  llmBody,
  mcpWriteOk: mcpWriteText.includes("Wrote"),
}));
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      agentBinPath,
      `#!/bin/sh\nexec "${process.execPath}" "${agentScriptPath}" "$@"\n`,
      { mode: 0o755 },
    );

    const execRuntime = defineRuntime({
      id: "local-inside",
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
        const sessionId = `inside_${crypto.randomUUID()}`;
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
          (m): m is Extract<McpServer, { type: "http" }> =>
            "type" in m && m.type === "http",
        );

        const session = {
          id: sessionId,
          placement: "in_process" as const,
          capabilities: {
            queue: { durable: false },
            attribution: "none" as const,
            images: false,
          },
          events(cb: (e: OarEvent) => void) {
            eventObservers.add(cb);
            return () => {
              eventObservers.delete(cb);
            };
          },
          rawEvents(cb: (r: RawEvent) => void) {
            rawObservers.add(cb);
            return () => {
              rawObservers.delete(cb);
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
          abort: async () => ({
            kind: "accepted" as const,
            seq: seq++,
            requestId: `abort_${seq}`,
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
              body: {
                kind: "prompt",
                input,
                ...(promptOpts?.inputId ? { inputId: promptOpts.inputId } : {}),
              },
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

            const mcpUrl = httpMcp?.url ?? "";
            const mcpToken = (httpMcp?.headers?.Authorization ?? "").replace(/^Bearer\s+/i, "");

            void (async () => {
              try {
                const stdout = await new Promise<string>((resolve, reject) => {
                  const child = spawnChild(installation.command, [mcpUrl, mcpToken], {
                    cwd: options.cwd,
                    stdio: ["ignore", "pipe", "pipe"],
                  });
                  const out: Buffer[] = [];
                  const err: Buffer[] = [];
                  child.stdout.on("data", (d: Buffer) => out.push(d));
                  child.stderr.on("data", (d: Buffer) => err.push(d));
                  child.once("error", reject);
                  child.once("close", (code) => {
                    if (code !== 0) {
                      reject(
                        new Error(
                          `Sandbox child exited ${code}: ${Buffer.concat(err).toString("utf8")}`,
                        ),
                      );
                    } else {
                      resolve(Buffer.concat(out).toString("utf8"));
                    }
                  });
                });

                emitFrame([
                  { kind: "text_delta", text: stdout.trim() },
                  { kind: "turn_ended", outcome: { kind: "completed" } },
                ]);
              } catch (err) {
                emitFrame([
                  {
                    kind: "turn_ended",
                    outcome: {
                      kind: "failed",
                      reason: err instanceof Error ? err.message : String(err),
                    },
                  },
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
        };
        return session as unknown as OarSession;
      },
    });

    const probeFn = async (): Promise<RawAgentProbeResult[]> => [
      {
        id: "local-inside",
        name: "Local Inside",
        installed: true,
        installationKind: "available",
        via: "executable",
        command: agentBinPath,
        version: "1.0.0",
        reason: null,
      },
    ];

    try {
      // Without a static API key, placement="inside" MUST be rejected
      const { serverStream: rejectStream } = createDuplexPair();
      await expect(
        startLocalAcpSession({
          channel: rejectStream,
          agentId: "local-inside",
          placement: "inside",
          tools: "client",
          cwd: workspaceDir,
          dataDir,
          runtimes: [execRuntime],
          probeAgents: probeFn,
          resolveHostApiKey: () => null,
          allowInternalUpstreamForTests: true,
        }),
      ).rejects.toThrow("requires a configured static API key");

      // With a static API key, placement="inside" runs in MXC bubblewrap + UDS proxy
      const { clientStream, serverStream } = createDuplexPair();
      const localSession = await startLocalAcpSession({
        channel: serverStream,
        agentId: "local-inside",
        placement: "inside",
        tools: "client",
        cwd: workspaceDir,
        dataDir,
        runtimes: [execRuntime],
        probeAgents: probeFn,
        resolveHostApiKey: () => ({
          provider: "openai",
          apiKey: realSecretKey,
          upstreamBaseUrl: `http://127.0.0.1:${mockUpstream.port}`,
          source: "test",
        }),
        allowInternalUpstreamForTests: true,
      });

      const assistantChunks: string[] = [];
      const acpStream = ndJsonStream(
        Writable.toWeb(clientStream.writable) as unknown as WritableStream<Uint8Array>,
        Readable.toWeb(clientStream.readable) as unknown as ReadableStream<Uint8Array>,
      );
      const acpClient = createAcpClientApp({ name: "local-inside-client" })
        .onNotification("session/update", ({ params }) => {
          if (
            params.update.sessionUpdate === "agent_message_chunk" &&
            params.update.content.type === "text"
          ) {
            assistantChunks.push(params.update.content.text);
          }
        })
        .onRequest("session/request_permission", async () => ({
          outcome: { outcome: "selected", optionId: "allow_once" },
        }))
        .connect(acpStream);

      try {
        await acpClient.agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "local-inside-client", version: "1.0.0" },
          clientCapabilities: {},
        });
        const { sessionId } = await acpClient.agent.request("session/new", {
          cwd: workspaceDir,
          mcpServers: [],
        });
        const promptRes = await acpClient.agent.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "run inside sandbox" }],
        });
        expect(promptRes.stopReason).toBe("end_turn");

        const report = JSON.parse(assistantChunks.join("")) as {
          hasRealKeyInEnv: boolean;
          apiKeyPrefix: string;
          llmStatus: number;
          llmBody: { ok: boolean; model: string };
          mcpWriteOk: boolean;
        };
        expect(report.hasRealKeyInEnv).toBe(false);
        expect(report.apiKeyPrefix).toBe("ar_sess_");
        expect(report.llmStatus).toBe(200);
        expect(report.llmBody).toEqual({ ok: true, model: "local-inside-ok" });
        expect(report.mcpWriteOk).toBe(true);
        expect(receivedAuthHeaders).toEqual([`Bearer ${realSecretKey}`]);
        expect(fs.readFileSync(path.join(workspaceDir, "inside-local.txt"), "utf8")).toBe(
          "written-from-local-inside-sandbox",
        );
      } finally {
        await localSession.close();
      }
    } finally {
      mockUpstream.stop();
    }
  }, 30_000);
});
