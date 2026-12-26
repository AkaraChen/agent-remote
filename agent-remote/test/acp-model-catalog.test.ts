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
  DEFAULT_MODEL_CACHE_TTL_MS,
  WORKSPACE_TOOLS_CONFIG_ID,
  buildSessionConfigOptions,
  clearModelCatalogCache,
  discoverRuntimeModels,
  resolveEffectiveOarModelAndEffort,
  serveAcpOverChannel,
  warmModelCatalogsInBackground,
  type AuthenticatedSshUser,
} from "../src/acp/index.ts";
import { acpSessions, openDatabase, user as userTable, type DatabaseContext } from "../src/db/index.ts";
import { runEmbeddedMigrations } from "../src/db/migrate.ts";
import { probeSandboxCapabilities } from "../src/sandbox/index.ts";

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
  failOnEffort?: boolean;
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
      if (params.failOnEffort && options.effort !== undefined) {
        throw new Error(`claude sends no effort for ${options.model ?? "model"}`);
      }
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

async function connectAcpClient(
  runtime: Runtime,
  dbCtx: DatabaseContext,
  user: AuthenticatedSshUser,
  dataDir: string,
  extraOpts?: {
    clientName?: string;
    localMode?: { allowHome?: boolean };
    tools?: "client" | "sandbox";
  },
) {
  const { serverChannel, clientReadable, clientWritable } = createInMemoryDuplexPair();
  const gateway = await serveAcpOverChannel({
    channel: serverChannel,
    db: dbCtx.db,
    user,
    execCommand: {
      agentId: runtime.id,
      placement: "outside",
      tools: extraOpts?.tools ?? "sandbox",
    },
    ...(extraOpts?.localMode ? { localMode: extraOpts.localMode } : {}),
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
    clientInfo: { name: extraOpts?.clientName ?? "catalog-test", version: "1" },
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

    // Memory cache hit within 5-minute default TTL
    expect(DEFAULT_MODEL_CACHE_TTL_MS).toBe(300_000);
    const second = await discoverRuntimeModels({
      runtime: rt,
      installation: inst,
      agentId: rt.id,
      placement: "outside",
      dataDir,
      useDiskCache: true,
      now: 120_000,
    });
    expect(second.map((m) => m.id)).toEqual(["usable-1"]);
    expect(listCalls).toBe(1);

    // Clear memory cache -> should hit 0600 disk cache within 5-minute TTL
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
      now: 200_000,
    });
    expect(fromDisk.map((m) => m.id)).toEqual(["usable-1"]);
    expect(listCalls).toBe(1);

    // Expired after 5-minute TTL -> re-queries runtime
    const refreshed = await discoverRuntimeModels({
      runtime: rt,
      installation: inst,
      agentId: rt.id,
      placement: "outside",
      dataDir,
      useDiskCache: true,
      now: 310_000,
    });
    expect(refreshed.map((m) => m.id)).toEqual(["usable-1"]);
    expect(listCalls).toBe(2);

    // warmModelCatalogsInBackground populates in-memory cache non-blockingly
    clearModelCatalogCache();
    await warmModelCatalogsInBackground({ dataDir, runtimes: [rt] });
    expect(listCalls).toBe(3);
    const afterWarm = await discoverRuntimeModels({
      runtime: rt,
      installation: inst,
      agentId: rt.id,
      placement: "outside",
      dataDir,
      useDiskCache: false,
    });
    expect(afterWarm.map((m) => m.id)).toEqual(["usable-1"]);
    expect(listCalls).toBe(3);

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

      // Lazy spawn: session/new does NOT spawn runtime.session yet
      expect(recordedOpens).toHaveLength(0);

      // Switch effort to xhigh BEFORE Turn 1 -> still 0 runtime.session opens
      const setEffortRes = await conn1.clientConn.request("session/set_config_option", {
        sessionId,
        configId: "reasoning_effort",
        value: "xhigh",
      });
      expect(setEffortRes.configOptions[1]).toMatchObject({
        id: "reasoning_effort",
        currentValue: "xhigh",
      });
      expect(recordedOpens).toHaveLength(0);

      // Switch model to claude-opus while effort is xhigh -> still 0 opens,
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
      expect(recordedOpens).toHaveLength(0);

      // Run Turn 1 -> triggers ONLY 1 runtime.session open with final converged { model: claude-opus, effort: high, effortFallback: "any" } and NO resume!
      const prompt1 = await conn1.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "turn1" }],
      });
      expect(prompt1.stopReason).toBe("end_turn");
      expect(recordedOpens).toHaveLength(1);
      expect(recordedOpens[0]!.options.model).toBe("claude-opus");
      expect(recordedOpens[0]!.options.effort).toBe("high");
      expect(recordedOpens[0]!.options.effortFallback).toBe("any");
      expect(recordedOpens[0]!.options.resume).toBeUndefined();

      // Between Turn 1 and Turn 2: consecutive switches (effort -> low, model -> orchestrator)
      // coalesce without spawning until Turn 2 session/prompt!
      const turn1NativeId = recordedOpens[0]!.sessionId;
      await conn1.clientConn.request("session/set_config_option", {
        sessionId,
        configId: "reasoning_effort",
        value: "low",
      });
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
        currentValue: "low",
      });
      // Still only 1 open until Turn 2 prompt!
      expect(recordedOpens).toHaveLength(1);

      // Run Turn 2 -> coalesces into 1 reopen WITH resume = turn1NativeId, omitting OAR effort!
      const prompt2 = await conn1.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "turn2" }],
      });
      expect(prompt2.stopReason).toBe("end_turn");
      expect(recordedOpens).toHaveLength(2);
      expect(recordedOpens[0]!.disposed).toBe(true);
      expect(recordedOpens[1]!.options.model).toBe("orchestrator");
      expect(recordedOpens[1]!.options.effort).toBeUndefined();
      expect(recordedOpens[1]!.options.resume).toBe(turn1NativeId);
    } finally {
      await conn1.close();
    }

    // Reconnect on a new ACP connection and call session/load -> restores persisted model & effort lazily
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
        currentValue: "low",
      });
      // Lazy on session/load too: still 2 opens until prompt
      expect(recordedOpens).toHaveLength(2);

      const prompt3 = await conn2.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "turn3" }],
      });
      expect(prompt3.stopReason).toBe("end_turn");
      expect(recordedOpens).toHaveLength(3);
      expect(recordedOpens[2]!.options.model).toBe("orchestrator");
      expect(recordedOpens[2]!.options.effort).toBeUndefined();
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
      // Deferred reopen until next session/prompt
      expect(rejectedOpens).toHaveLength(1);

      await connReject.clientConn.request("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "t2" }],
      });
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

  it("validates localMode cwd BEFORE listModels and retries without effort if runtime refuses effort at open", async () => {
    const dataDir = createTempDir("acp-cfg-safety-");
    const { dbCtx, user } = createTestDbAndUser();

    // 1. localMode with unsafe $HOME must reject BEFORE calling listModels or writing acp_sessions
    let listCalls = 0;
    const guardRuntime = createCatalogTestRuntime({
      id: "guard-agent",
      listModelsResult: async () => {
        listCalls++;
        return { kind: "ok", models: sampleModels };
      },
      recordedOpens: [],
    });
    const { serverChannel, clientReadable, clientWritable } = createInMemoryDuplexPair();
    const gw = await serveAcpOverChannel({
      channel: serverChannel,
      db: dbCtx.db,
      user,
      execCommand: { agentId: guardRuntime.id, placement: "outside", tools: "client" },
      dataDir,
      localMode: { allowHome: false },
      runtimes: [guardRuntime],
    });
    const cli = createAcpClientApp({ name: "guard-cli" }).connect(
      ndJsonStream(
        Writable.toWeb(clientWritable) as unknown as WritableStream<Uint8Array>,
        Readable.toWeb(clientReadable) as unknown as ReadableStream<Uint8Array>,
      ),
    );
    try {
      await cli.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION });
      let caught: unknown;
      try {
        await cli.agent.request("session/new", { cwd: os.homedir(), mcpServers: [] });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      expect((caught as { code?: number })?.code).toBe(-32602);
      expect(listCalls).toBe(0);
      expect(dbCtx.db.select().from(acpSessions).all()).toHaveLength(0);
    } finally {
      clientWritable.end();
      await gw.dispose();
    }

    // 2. Runtime that refuses effort at open -> ensureLiveOarSession retries without effort keeping model
    const fallbackOpens: RecordedSessionOpen[] = [];
    const effortRefusalRuntime = createCatalogTestRuntime({
      id: "effort-refusal-agent",
      listModelsResult: { kind: "ok", models: sampleModels },
      failOnEffort: true,
      recordedOpens: fallbackOpens,
    });
    const connFallback = await connectAcpClient(effortRefusalRuntime, dbCtx, user, dataDir);
    try {
      const created = await connFallback.clientConn.request("session/new", {
        cwd: dataDir,
        mcpServers: [],
      });
      const promptRes = await connFallback.clientConn.request("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "fallback-check" }],
      });
      expect(promptRes.stopReason).toBe("end_turn");
      expect(fallbackOpens).toHaveLength(1);
      expect(fallbackOpens[0]!.options.model).toBe("gemini-neon");
      expect(fallbackOpens[0]!.options.effort).toBeUndefined();
    } finally {
      await connFallback.close();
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

  it("keeps DSH on client tools and rejects workspace switches", async () => {
    const { dbCtx, user } = createTestDbAndUser();
    const runtime = createCatalogTestRuntime({
      id: "catalog-dsh",
      listModelsResult: { kind: "ok", models: sampleModels },
      configureMode: "none",
      recordedOpens: [],
    });
    const conn = await connectAcpClient(runtime, dbCtx, user, createTempDir("dsh-data-"), {
      clientName: "@zaimokuza/dsh-acp-adapter",
      localMode: {},
      tools: "client",
    });
    try {
      const created = await conn.clientConn.request("session/new", {
        cwd: createTempDir("dsh-workspace-"), mcpServers: [],
      });
      expect(created.configOptions?.map(o => o.id)).toEqual(["model", "reasoning_effort"]);
      let rejected: unknown = null;
      try {
        await conn.clientConn.request("session/set_config_option", {
          sessionId: created.sessionId, configId: WORKSPACE_TOOLS_CONFIG_ID, value: "sandbox",
        });
      } catch (err) {
        rejected = err;
      }
      expect(rejected).toBeTruthy();
      expect(String((rejected as { message?: unknown })?.message ?? rejected)).toContain("Invalid params");
    } finally {
      await conn.close();
      dbCtx.close();
    }
  });

  it("exposes workspace_tools configOption even when usableModels is empty, switches client <-> sandbox dynamically, and restores via session/load + migration 0004", async () => {
    // 1. Unit check: buildSessionConfigOptions with empty models still returns workspace_tools when supported
    const emptyWithTools = buildSessionConfigOptions({
      usableModels: [],
      toolsConfig: { supported: true, currentTools: "client" },
    });
    expect(emptyWithTools.configOptions).toHaveLength(1);
    expect(emptyWithTools.configOptions![0]).toMatchObject({
      type: "select",
      id: WORKSPACE_TOOLS_CONFIG_ID,
      name: "工作位置",
      currentValue: "client",
    });

    const withModelsAndTools = buildSessionConfigOptions({
      usableModels: sampleModels,
      toolsConfig: { supported: true, currentTools: "sandbox" },
    });
    expect(withModelsAndTools.configOptions).toHaveLength(3);
    expect(withModelsAndTools.configOptions![2]).toMatchObject({
      id: WORKSPACE_TOOLS_CONFIG_ID,
      currentValue: "sandbox",
    });

    // 2. Embedded migration 0004 is idempotent and adds tools_location column
    const { dbCtx, user } = createTestDbAndUser();
    expect(() => runEmbeddedMigrations(dbCtx.db)).not.toThrow();

    if (!probeSandboxCapabilities().canEnforceNoneNetwork) {
      dbCtx.close();
      return;
    }

    const dataDir = createTempDir("acp-tools-switch-data-");
    const workspaceDir = createTempDir("acp-tools-switch-ws-");
    const recordedOpens: RecordedSessionOpen[] = [];
    const runtime = createCatalogTestRuntime({
      id: "catalog-tools-switch",
      listModelsResult: { kind: "ok", models: sampleModels },
      configureMode: "none",
      recordedOpens,
    });

    const conn1 = await connectAcpClient(runtime, dbCtx, user, dataDir, {
      localMode: {},
      tools: "client",
    });

    let sessionId = "";
    try {
      const created = await conn1.clientConn.request("session/new", {
        cwd: workspaceDir,
        mcpServers: [],
      });
      sessionId = created.sessionId;
      const toolsOpt = created.configOptions?.find(
        (o) => o.id === WORKSPACE_TOOLS_CONFIG_ID,
      );
      expect(toolsOpt).toMatchObject({
        type: "select",
        id: WORKSPACE_TOOLS_CONFIG_ID,
        name: "工作位置",
        currentValue: "client",
      });

      // Turn 1 runs in client workspace
      await conn1.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "turn1-client" }],
      });
      expect(recordedOpens).toHaveLength(1);
      expect(recordedOpens[0]!.options.cwd).toBe(workspaceDir);

      // Switch workspace_tools -> sandbox
      const switched = await conn1.clientConn.request("session/set_config_option", {
        sessionId,
        configId: WORKSPACE_TOOLS_CONFIG_ID,
        value: "sandbox",
      });
      expect(
        switched.configOptions.find((o) => o.id === WORKSPACE_TOOLS_CONFIG_ID),
      ).toMatchObject({
        currentValue: "sandbox",
      });
      // Old OAR session disposed on switch
      expect(recordedOpens[0]!.disposed).toBe(true);

      // Turn 2 runs in sandbox workspace without reusing old nativeSessionId
      await conn1.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "turn2-sandbox" }],
      });
      expect(recordedOpens).toHaveLength(2);
      expect(recordedOpens[1]!.options.cwd).toBe(
        path.resolve(dataDir, "local-workspaces", sessionId),
      );
      expect(recordedOpens[1]!.options.resume).toBeUndefined();

      // DB row persisted toolsLocation = "sandbox"
      const row = dbCtx.db.select().from(acpSessions).all().find((r) => r.id === sessionId);
      expect(row?.toolsLocation).toBe("sandbox");
    } finally {
      await conn1.close();
    }

    // DSH must not resume sandbox context against local files or change the saved session.
    const dsh = await connectAcpClient(runtime, dbCtx, user, dataDir, {
      clientName: "dsh-agent-share",
      localMode: {},
      tools: "client",
    });
    try {
      let loadRejected: unknown = null;
      try {
        await dsh.clientConn.request("session/load", {
          sessionId, cwd: workspaceDir, mcpServers: [],
        });
      } catch (err) {
        loadRejected = err;
      }
      expect(loadRejected).toBeTruthy();
      expect(String((loadRejected as { message?: unknown })?.message ?? loadRejected)).toContain("Invalid params");
      expect(dsh.updates).toHaveLength(0);
    } finally {
      await dsh.close();
    }

    // Reconnect and session/load -> restores toolsLocation = "sandbox"
    const conn2 = await connectAcpClient(runtime, dbCtx, user, dataDir, {
      localMode: {},
      tools: "client",
    });
    try {
      const loaded = await conn2.clientConn.request("session/load", {
        sessionId,
        cwd: workspaceDir,
        mcpServers: [],
      });
      expect(
        loaded.configOptions?.find((o) => o.id === WORKSPACE_TOOLS_CONFIG_ID),
      ).toMatchObject({
        currentValue: "sandbox",
      });

      // Switch back to client
      const backToClient = await conn2.clientConn.request("session/set_config_option", {
        sessionId,
        configId: WORKSPACE_TOOLS_CONFIG_ID,
        value: "client",
      });
      expect(
        backToClient.configOptions.find((o) => o.id === WORKSPACE_TOOLS_CONFIG_ID),
      ).toMatchObject({
        currentValue: "client",
      });
      const rowAfter = dbCtx.db.select().from(acpSessions).all().find((r) => r.id === sessionId);
      expect(rowAfter?.toolsLocation).toBe("client");
    } finally {
      await conn2.close();
      dbCtx.close();
    }
  });
});
