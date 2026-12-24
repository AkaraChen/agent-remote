import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import {
  client as createAcpClientApp,
  ndJsonStream,
  PROTOCOL_VERSION,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import {
  defineRuntime,
  type ControlOutcome,
  type Event as OarEvent,
  type ListModelsResult,
  type ModelEntry,
  type RawEvent,
  type Runtime,
  type Session as OarSession,
  type SessionConfiguration,
  type SessionOptions,
} from "@botiverse/oar";
import {
  buildSessionConfigOptions,
  clearModelCatalogCache,
  discoverRuntimeModels,
  resolveEffectiveOarModelAndEffort,
  serveAcpOverChannel,
  type AuthenticatedSshUser,
} from "../src/acp/index.ts";
import { openDatabase, user as userTable, type DatabaseContext } from "../src/db/index.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearModelCatalogCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTestDbAndUser(): { dbCtx: DatabaseContext; user: AuthenticatedSshUser } {
  const dbCtx = openDatabase(":memory:");
  const now = new Date();
  const testUser: AuthenticatedSshUser = {
    id: "user-model-test",
    username: "tester",
    name: "Tester",
    role: "admin",
    disabledAgents: [],
  };
  dbCtx.db
    .insert(userTable)
    .values({
      id: testUser.id,
      name: testUser.name,
      email: "tester@example.com",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
      username: testUser.username,
      displayUsername: testUser.username,
      role: testUser.role,
      banned: false,
      disabledAgents: "[]",
    })
    .run();
  return { dbCtx, user: testUser };
}

function createInMemoryDuplexPair() {
  const c2s = new PassThrough();
  const s2c = new PassThrough();
  return {
    serverChannel: { readable: c2s as Readable, writable: s2c as Writable },
    clientReadable: s2c as Readable,
    clientWritable: c2s as Writable,
  };
}

interface RecordedSessionOpen {
  sessionId: string;
  options: SessionOptions;
  configureCalls: SessionConfiguration[];
  disposed: boolean;
}

function createCatalogTestRuntime(params: {
  id?: string;
  listModelsResult?: ListModelsResult | (() => Promise<ListModelsResult>);
  omitListModels?: boolean;
  configureMode?: "none" | "accept" | "reject";
  failResumeOnce?: boolean;
  delayPromptMs?: number;
  onPromptStarted?: () => void;
  recordedOpens: RecordedSessionOpen[];
}): Runtime {
  const id = params.id ?? "catalog-agent";
  let resumeFailedOnce = false;

  const baseDef = {
    id,
    installation: async () => ({
      kind: "available" as const,
      via: "executable" as const,
      command: "/usr/bin/true",
      version: "1.2.3",
    }),
    ...(!params.omitListModels
      ? {
          listModels: async (): Promise<ListModelsResult> => {
            if (typeof params.listModelsResult === "function") {
              return params.listModelsResult();
            }
            return (
              params.listModelsResult ?? {
                kind: "ok" as const,
                models: [],
              }
            );
          },
        }
      : {}),
    session: async (_installation: unknown, options: SessionOptions): Promise<OarSession> => {
      if (options.resume && params.failResumeOnce && !resumeFailedOnce) {
        resumeFailedOnce = true;
        throw new Error("Simulated resume failure");
      }

      const sessionId = options.resume || `native_${crypto.randomUUID()}`;
      const record: RecordedSessionOpen = {
        sessionId,
        options,
        configureCalls: [],
        disposed: false,
      };
      params.recordedOpens.push(record);

      let activeModel = options.model ?? null;
      let activeEffort = options.effort ?? null;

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

      const makeControlOutcome = (kind: "accepted" | "rejected"): ControlOutcome => {
        const reqId = `req_${crypto.randomUUID()}`;
        const reqSeq = seq++;
        const base = {
          request: {
            kind: "request" as const,
            sessionId,
            agentPath: [],
            seq: reqSeq,
            receivedAt: Date.now(),
            id: reqId,
            direction: "toRuntime" as const,
            body: { kind: "control" as const, action: "configure" as const },
          },
          response: {
            kind: "response" as const,
            sessionId,
            agentPath: [],
            seq: seq++,
            receivedAt: Date.now(),
            requestId: reqId,
            body:
              kind === "accepted"
                ? { kind: "accepted" as const }
                : { kind: "rejected" as const, code: "unsupported" as const, reason: "rejected" },
          },
          seq: reqSeq,
          requestId: reqId,
        };
        if (kind === "accepted") {
          return { ...base, kind: "accepted" as const } as unknown as ControlOutcome;
        }
        return {
          ...base,
          kind: "rejected" as const,
          code: "unsupported" as const,
          reason: "rejected by test runtime",
        } as unknown as ControlOutcome;
      };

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
        model: () => ({ value: activeModel, seq: -1 }),
        effort: () => ({ value: activeEffort, seq: -1 }),
        serviceTier: () => ({ value: null, seq: -1 }),
        usage: () => ({ value: { total: null }, seq: -1 }),
        contextUsage: () => ({ value: null, seq: -1 }),
        status: () => ({ value: { kind: "idle" as const }, seq: -1 }),
        ...(params.configureMode === "accept" || params.configureMode === "reject"
          ? {
              configure: async (cfg: SessionConfiguration): Promise<ControlOutcome> => {
                record.configureCalls.push(cfg);
                if (params.configureMode === "accept") {
                  if (cfg.model !== undefined) activeModel = cfg.model;
                  if (cfg.effort !== undefined) activeEffort = cfg.effort;
                  return makeControlOutcome("accepted");
                }
                return makeControlOutcome("rejected");
              },
            }
          : {}),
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
          params.onPromptStarted?.();
          const run = async () => {
            if (params.delayPromptMs) {
              await new Promise((r) => setTimeout(r, params.delayPromptMs));
            }
            emitFrame([
              {
                kind: "text_delta",
                text: `reply:${input}[model=${activeModel ?? "none"},effort=${activeEffort ?? "none"}]`,
              },
            ]);
            emitFrame([{ kind: "turn_ended", outcome: { kind: "completed" } }]);
          };
          void run();
          return {
            kind: "accepted" as const,
            seq: reqSeq,
            requestId,
            request: reqRec,
            response: resRec,
          } as unknown as ControlOutcome;
        },
        queue: async () => makeControlOutcome("rejected"),
        steerOrQueue: async () => {
          throw new Error("not implemented");
        },
        deliver: async () => {
          throw new Error("not implemented");
        },
        abort: async () => makeControlOutcome("accepted"),
        dispose: async () => {
          record.disposed = true;
        },
      };

      return session as unknown as OarSession;
    },
  };

  return defineRuntime(baseDef as Parameters<typeof defineRuntime>[0]);
}

async function connectAcpClient(runtime: Runtime, dbCtx: DatabaseContext, user: AuthenticatedSshUser, dataDir: string) {
  const { serverChannel, clientReadable, clientWritable } = createInMemoryDuplexPair();
  const gateway = await serveAcpOverChannel({
    channel: serverChannel,
    db: dbCtx.db,
    user,
    execCommand: {
      agentId: runtime.id,
      placement: "outside",
      tools: "sandbox",
    },
    dataDir,
    runtimes: [runtime],
  });

  const updates: Array<{ sessionId: string; update: unknown }> = [];
  const acpClientApp = createAcpClientApp({ name: "acp-model-catalog-test" }).onNotification(
    "session/update",
    async ({ params }) => {
      updates.push(params);
    },
  );
  const clientStream = ndJsonStream(
    Writable.toWeb(clientWritable) as unknown as WritableStream<Uint8Array>,
    Readable.toWeb(clientReadable) as unknown as ReadableStream<Uint8Array>,
  );
  const clientConn = acpClientApp.connect(clientStream);

  await clientConn.agent.request("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
  });

  return {
    clientConn: clientConn.agent,
    gateway,
    updates,
    close: async () => {
      clientWritable.end();
      await gateway.dispose();
    },
  };
}

describe("ACP model catalog unit logic", () => {
  it("filters disabled models, prefixes distinct multi-provider names, builds union efforts, and clamps/omits effective OAR effort", () => {
    const models: ModelEntry[] = [
      {
        id: "gemini-neon",
        displayName: "Gemini Neon",
        default: true,
        provider: { id: "google", displayName: "Google" },
        effortLevels: ["low", "medium", "high", "xhigh"],
        effortDetails: [
          { id: "xhigh", displayName: "Extra High", description: "Deep reasoning" },
        ],
        defaultEffort: "high",
      },
      {
        id: "opus-alias",
        resolvedId: "claude-opus-5-5",
        displayName: "Claude Opus 5.5",
        provider: { id: "anthropic", displayName: "Anthropic" },
        effortLevels: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
      {
        id: "orchestrator",
        displayName: "Orchestrator",
        provider: { id: "google", displayName: "Google" },
      },
    ];

    const built = buildSessionConfigOptions({ usableModels: models });
    expect(built.selectedModel).toBe("gemini-neon");
    expect(built.selectedEffort).toBe("high");
    expect(built.configOptions).toHaveLength(2);

    const modelOpt = built.configOptions![0]!;
    expect(modelOpt.id).toBe("model");
    expect(modelOpt.category).toBe("model");
    expect(modelOpt.type).toBe("select");
    if (modelOpt.type === "select") {
      expect(modelOpt.currentValue).toBe("gemini-neon");
      expect(modelOpt.options).toEqual([
        { value: "gemini-neon", name: "Google / Gemini Neon" },
        {
          value: "opus-alias",
          name: "Anthropic / Claude Opus 5.5",
          description: "claude-opus-5-5",
        },
        { value: "orchestrator", name: "Google / Orchestrator" },
      ]);
    }

    const effortOpt = built.configOptions![1]!;
    expect(effortOpt.id).toBe("reasoning_effort");
    expect(effortOpt.category).toBe("thought_level");
    expect(effortOpt.type).toBe("select");
    if (effortOpt.type === "select") {
      expect(effortOpt.currentValue).toBe("high");
      expect(effortOpt.options).toEqual([
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra High", description: "Deep reasoning" },
      ]);
    }

    // Clamp xhigh -> high for Claude Opus 5.5
    expect(
      resolveEffectiveOarModelAndEffort({
        usableModels: models,
        selectedModel: "opus-alias",
        selectedEffort: "xhigh",
      }),
    ).toEqual({ model: "opus-alias", effort: "high" });

    // Omit effort for Orchestrator (no effortLevels)
    expect(
      resolveEffectiveOarModelAndEffort({
        usableModels: models,
        selectedModel: "orchestrator",
        selectedEffort: "xhigh",
      }),
    ).toEqual({ model: "orchestrator" });
  });

  it("caches listModels in memory (60s TTL) and on disk (0600) for local probes, and returns [] on unauthenticated/unsupported", async () => {
    const dataDir = createTempDir("model-cache-");
    let listCalls = 0;
    const rt = createCatalogTestRuntime({
      id: "cache-agent",
      recordedOpens: [],
      listModelsResult: async () => {
        listCalls++;
        return {
          kind: "ok",
          models: [
            { id: "usable-1", displayName: "Usable 1", effortLevels: ["low", "high"] },
            { id: "disabled-1", displayName: "Disabled", disabled: { reason: "deprecated" } },
          ],
        };
      },
    });
    const inst = {
      kind: "available" as const,
      via: "executable" as const,
      command: "/usr/bin/true",
      version: "1.2.3",
    };

    const first = await discoverRuntimeModels({
      runtime: rt,
      installation: inst,
      agentId: rt.id,
      placement: "outside",
      dataDir,
      useDiskCache: true,
      now: 1_000,
    });
    expect(first.map((m) => m.id)).toEqual(["usable-1"]);
    expect(listCalls).toBe(1);

    // Memory cache hit within 60s
    const second = await discoverRuntimeModels({
      runtime: rt,
      installation: inst,
      agentId: rt.id,
      placement: "outside",
      dataDir,
      useDiskCache: true,
      now: 30_000,
    });
    expect(second.map((m) => m.id)).toEqual(["usable-1"]);
    expect(listCalls).toBe(1);

    // Clear memory cache -> should hit 0600 disk cache within 60s
    clearModelCatalogCache();
    const cacheFile = path.join(dataDir, "model-cache", "cache-agent.json");
    expect(fs.existsSync(cacheFile)).toBe(true);
    if (process.platform !== "win32") {
      const mode = fs.statSync(cacheFile).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    const fromDisk = await discoverRuntimeModels({
      runtime: rt,
      installation: inst,
      agentId: rt.id,
      placement: "outside",
      dataDir,
      useDiskCache: true,
      now: 45_000,
    });
    expect(fromDisk.map((m) => m.id)).toEqual(["usable-1"]);
    expect(listCalls).toBe(1);

    // Expired after 60s -> re-queries runtime
    const refreshed = await discoverRuntimeModels({
      runtime: rt,
      installation: inst,
      agentId: rt.id,
      placement: "outside",
      dataDir,
      useDiskCache: true,
      now: 70_000,
    });
    expect(refreshed.map((m) => m.id)).toEqual(["usable-1"]);
    expect(listCalls).toBe(2);

    // Unauthenticated returns []
    const unauthRt = createCatalogTestRuntime({
      id: "unauth-agent",
      recordedOpens: [],
      listModelsResult: { kind: "unauthenticated", detail: "login required" },
    });
    expect(
      await discoverRuntimeModels({
        runtime: unauthRt,
        installation: inst,
        agentId: unauthRt.id,
        placement: "outside",
      }),
    ).toEqual([]);
  });
});

describe("ACP gateway configOptions & session/set_config_option E2E", () => {
  const sampleModels: ModelEntry[] = [
    {
      id: "gemini-neon",
      displayName: "Gemini Neon",
      default: true,
      effortLevels: ["low", "medium", "high", "xhigh"],
      defaultEffort: "high",
    },
    {
      id: "claude-opus",
      displayName: "Claude Opus",
      effortLevels: ["low", "medium", "high"],
      defaultEffort: "medium",
    },
    {
      id: "orchestrator",
      displayName: "Orchestrator",
    },
  ];

  it("returns configOptions on session/new, switches before Turn 1 without resume, clamps/omits effort while preserving union options, and restores on session/load", async () => {
    const dataDir = createTempDir("acp-cfg-e2e-");
    const { dbCtx, user } = createTestDbAndUser();
    const recordedOpens: RecordedSessionOpen[] = [];
    const runtime = createCatalogTestRuntime({
      id: "catalog-reopen",
      listModelsResult: { kind: "ok", models: sampleModels },
      configureMode: "none",
      recordedOpens,
    });

    const conn1 = await connectAcpClient(runtime, dbCtx, user, dataDir);
    let sessionId = "";
    try {
      const created = await conn1.clientConn.request("session/new", {
        cwd: dataDir,
        mcpServers: [],
      });
      sessionId = created.sessionId;
      expect(created.configOptions).toBeDefined();
      expect(created.configOptions).toHaveLength(2);
      expect(created.configOptions![0]).toMatchObject({
        id: "model",
        category: "model",
        currentValue: "gemini-neon",
      });
      expect(created.configOptions![1]).toMatchObject({
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: "high",
      });

      // Initial eager open received default model + effort
      expect(recordedOpens).toHaveLength(1);
      expect(recordedOpens[0]!.options.model).toBe("gemini-neon");
      expect(recordedOpens[0]!.options.effort).toBe("high");
      expect(recordedOpens[0]!.options.resume).toBeUndefined();

      // Switch effort to xhigh BEFORE Turn 1 -> reopens WITHOUT resume
      const setEffortRes = await conn1.clientConn.request("session/set_config_option", {
        sessionId,
        configId: "reasoning_effort",
        value: "xhigh",
      });
      expect(setEffortRes.configOptions[1]).toMatchObject({
        id: "reasoning_effort",
        currentValue: "xhigh",
      });
      expect(recordedOpens).toHaveLength(2);
      expect(recordedOpens[0]!.disposed).toBe(true);
      expect(recordedOpens[1]!.options.model).toBe("gemini-neon");
      expect(recordedOpens[1]!.options.effort).toBe("xhigh");
      expect(recordedOpens[1]!.options.resume).toBeUndefined();

      // Switch model to claude-opus while effort is xhigh -> clamps OAR effort to high,
      // keeps union options (including xhigh) in reasoning_effort so DSH convergeConfig never rolls back!
      const setModelClampRes = await conn1.clientConn.request("session/set_config_option", {
        sessionId,
        configId: "model",
        value: "claude-opus",
      });
      expect(setModelClampRes.configOptions[0]).toMatchObject({
        id: "model",
        currentValue: "claude-opus",
      });
      const effortOptAfterClamp = setModelClampRes.configOptions[1] as Extract<
        SessionConfigOption,
        { type: "select" }
      >;
      expect(effortOptAfterClamp.currentValue).toBe("xhigh");
      expect(effortOptAfterClamp.options.map((o) => ("value" in o ? o.value : ""))).toEqual([
        "low",
        "medium",
        "high",
        "xhigh",
      ]);
      expect(recordedOpens).toHaveLength(3);
      expect(recordedOpens[2]!.options.model).toBe("claude-opus");
      expect(recordedOpens[2]!.options.effort).toBe("high");
      expect(recordedOpens[2]!.options.resume).toBeUndefined();

      // Run Turn 1
      const prompt1 = await conn1.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "turn1" }],
      });
      expect(prompt1.stopReason).toBe("end_turn");

      // Between Turn 1 and Turn 2: switch to orchestrator (no effortLevels) ->
      // reopens WITH resume = native session id from Turn 1, and omits OAR effort!
      const turn1NativeId = recordedOpens[2]!.sessionId;
      const setNoEffortRes = await conn1.clientConn.request("session/set_config_option", {
        sessionId,
        configId: "model",
        value: "orchestrator",
      });
      expect(setNoEffortRes.configOptions[0]).toMatchObject({
        id: "model",
        currentValue: "orchestrator",
      });
      expect(setNoEffortRes.configOptions[1]).toMatchObject({
        id: "reasoning_effort",
        currentValue: "xhigh",
      });
      expect(recordedOpens).toHaveLength(4);
      expect(recordedOpens[3]!.options.model).toBe("orchestrator");
      expect(recordedOpens[3]!.options.effort).toBeUndefined();
      expect(recordedOpens[3]!.options.resume).toBe(turn1NativeId);

      // Run Turn 2 on reopened session
      const prompt2 = await conn1.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "turn2" }],
      });
      expect(prompt2.stopReason).toBe("end_turn");
    } finally {
      await conn1.close();
    }

    // Reconnect on a new ACP connection and call session/load -> restores persisted model & effort
    const conn2 = await connectAcpClient(runtime, dbCtx, user, dataDir);
    try {
      const loaded = await conn2.clientConn.request("session/load", {
        sessionId,
        cwd: dataDir,
        mcpServers: [],
      });
      expect(loaded.configOptions).toBeDefined();
      expect(loaded.configOptions![0]).toMatchObject({
        id: "model",
        currentValue: "orchestrator",
      });
      expect(loaded.configOptions![1]).toMatchObject({
        id: "reasoning_effort",
        currentValue: "xhigh",
      });
      expect(recordedOpens).toHaveLength(5);
      expect(recordedOpens[4]!.options.model).toBe("orchestrator");
      expect(recordedOpens[4]!.options.effort).toBeUndefined();
    } finally {
      await conn2.close();
      dbCtx.close();
    }
  });

  it("uses oarSession.configure() in-place between turns when accepted, and falls back to reopen (with fresh fallback if resume fails) when rejected", async () => {
    const dataDir = createTempDir("acp-cfg-configure-");
    const { dbCtx, user } = createTestDbAndUser();

    // 1. Accepted configure() path
    const acceptedOpens: RecordedSessionOpen[] = [];
    const acceptRuntime = createCatalogTestRuntime({
      id: "catalog-configure-ok",
      listModelsResult: { kind: "ok", models: sampleModels },
      configureMode: "accept",
      recordedOpens: acceptedOpens,
    });
    const connAccept = await connectAcpClient(acceptRuntime, dbCtx, user, dataDir);
    try {
      const created = await connAccept.clientConn.request("session/new", {
        cwd: dataDir,
        mcpServers: [],
      });
      await connAccept.clientConn.request("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "t1" }],
      });

      await connAccept.clientConn.request("session/set_config_option", {
        sessionId: created.sessionId,
        configId: "model",
        value: "orchestrator",
      });
      // Still only 1 OAR session opened; configure() received model + effort: null
      expect(acceptedOpens).toHaveLength(1);
      expect(acceptedOpens[0]!.configureCalls).toEqual([
        { model: "orchestrator", effort: null },
      ]);
    } finally {
      await connAccept.close();
    }

    // 2. Rejected configure() -> resume reopen fails once -> falls back to fresh session
    const rejectedOpens: RecordedSessionOpen[] = [];
    const rejectRuntime = createCatalogTestRuntime({
      id: "catalog-configure-reject",
      listModelsResult: { kind: "ok", models: sampleModels },
      configureMode: "reject",
      failResumeOnce: true,
      recordedOpens: rejectedOpens,
    });
    const connReject = await connectAcpClient(rejectRuntime, dbCtx, user, dataDir);
    try {
      const created = await connReject.clientConn.request("session/new", {
        cwd: dataDir,
        mcpServers: [],
      });
      await connReject.clientConn.request("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "t1" }],
      });

      await connReject.clientConn.request("session/set_config_option", {
        sessionId: created.sessionId,
        configId: "model",
        value: "claude-opus",
      });
      expect(rejectedOpens[0]!.configureCalls).toEqual([
        { model: "claude-opus", effort: "high" },
      ]);
      expect(rejectedOpens).toHaveLength(2);
      expect(rejectedOpens[0]!.disposed).toBe(true);
      expect(rejectedOpens[1]!.options.model).toBe("claude-opus");
      expect(rejectedOpens[1]!.options.effort).toBe("high");
      // Fresh fallback succeeded without resume after simulated resume failure
      expect(rejectedOpens[1]!.options.resume).toBeUndefined();
    } finally {
      await connReject.close();
      dbCtx.close();
    }
  });

  it("rejects invalid set_config_option requests and omits configOptions when listModels is absent", async () => {
    const dataDir = createTempDir("acp-cfg-errors-");
    const { dbCtx, user } = createTestDbAndUser();

    // Runtime without listModels
    const noModelsRuntime = createCatalogTestRuntime({
      id: "no-models-agent",
      omitListModels: true,
      recordedOpens: [],
    });
    const connNoModels = await connectAcpClient(noModelsRuntime, dbCtx, user, dataDir);
    try {
      const created = await connNoModels.clientConn.request("session/new", {
        cwd: dataDir,
        mcpServers: [],
      });
      expect(created.configOptions).toBeUndefined();
    } finally {
      await connNoModels.close();
    }

    // Invalid params & active turn guard
    let promptStartedResolve!: () => void;
    const promptStarted = new Promise<void>((r) => {
      promptStartedResolve = r;
    });
    const busyRuntime = createCatalogTestRuntime({
      id: "busy-agent",
      listModelsResult: { kind: "ok", models: sampleModels },
      delayPromptMs: 250,
      onPromptStarted: () => promptStartedResolve(),
      recordedOpens: [],
    });
    const connBusy = await connectAcpClient(busyRuntime, dbCtx, user, dataDir);
    try {
      const created = await connBusy.clientConn.request("session/new", {
        cwd: dataDir,
        mcpServers: [],
      });

      const expectInvalidParams = async (fn: () => Promise<unknown>) => {
        let caught: unknown;
        try {
          await fn();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeDefined();
        expect((caught as { code?: number })?.code).toBe(-32602);
      };

      await expectInvalidParams(() =>
        connBusy.clientConn.request("session/set_config_option", {
          sessionId: "unknown-session",
          configId: "model",
          value: "claude-opus",
        }),
      );

      await expectInvalidParams(() =>
        connBusy.clientConn.request("session/set_config_option", {
          sessionId: created.sessionId,
          configId: "nonexistent",
          value: "claude-opus",
        }),
      );

      await expectInvalidParams(() =>
        connBusy.clientConn.request("session/set_config_option", {
          sessionId: created.sessionId,
          configId: "model",
          value: "not-a-valid-model",
        }),
      );

      // Start turn and reject set_config_option while running
      const turnPromise = connBusy.clientConn.request("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "slow" }],
      });
      await promptStarted;

      await expectInvalidParams(() =>
        connBusy.clientConn.request("session/set_config_option", {
          sessionId: created.sessionId,
          configId: "model",
          value: "claude-opus",
        }),
      );

      await turnPromise;
    } finally {
      await connBusy.close();
      dbCtx.close();
    }
  });
});
