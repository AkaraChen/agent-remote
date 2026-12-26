import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import {
  client as createAcpClientApp,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type QuotaPool,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import {
  defineRuntime,
  utcInstantFromDate,
  type AccountUsageSnapshot,
  type ContextUsage,
  type ControlOutcome,
  type Event as OarEvent,
  type RawEvent,
  type Runtime,
  type Session as OarSession,
  type SessionOptions,
  type TokenTotals,
} from "@botiverse/oar";
import { asc, eq } from "drizzle-orm";
import {
  appendAcpSessionEvent,
  copyAcpSessionEvents,
  createAcpSession,
  getAcpSessionEvents,
  serveAcpOverChannel,
  type AuthenticatedSshUser,
} from "../src/acp/index.ts";
import {
  acpSessionEvents,
  openDatabase,
  user as userTable,
  type DatabaseContext,
} from "../src/db/index.ts";
import {
  formatIsoDuration,
  translateAccountUsageToQuotaPools,
  translateOarEventToAcpUpdates,
  translateOarTokenTotalsToAcpUsage,
} from "../src/engine/index.ts";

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

function createTestDbAndUser(): { dbCtx: DatabaseContext; user: AuthenticatedSshUser } {
  const dbCtx = openDatabase(":memory:");
  const now = new Date();
  const testUser: AuthenticatedSshUser = {
    id: "user-usage-quota-test",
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

function makeUsageEvent(usage: Extract<OarEvent, { kind: "usage" }>["usage"]): OarEvent {
  return {
    kind: "usage",
    sessionId: "sess_1",
    agentPath: [],
    seq: 1,
    receivedAt: Date.now(),
    usage,
  };
}

interface MockTurnPlan {
  events?: Array<Record<string, unknown>>;
  outcome?:
    | { kind: "completed" }
    | { kind: "aborted" }
    | {
        kind: "failed";
        failure: "quota";
        reason: string;
        resetsAt?: ReturnType<typeof utcInstantFromDate> extends infer T ? Exclude<T, null> : never;
        rateLimitType?: string;
      };
  sessionUsageTotal?: TokenTotals | null;
}

function createUsageQuotaMockRuntime(params?: {
  id?: string;
  accountUsage?: () => Promise<AccountUsageSnapshot>;
  refuseFork?: boolean;
  onPrompt?: (input: string, turnIndex: number, options: SessionOptions) => MockTurnPlan;
}): Runtime {
  const id = params?.id ?? "usage-test-agent";
  let turnIndex = 0;

  const baseDef = {
    id,
    installation: async () => ({
      kind: "available" as const,
      via: "executable" as const,
      command: "/usr/bin/true",
      version: "1.2.3",
    }),
    ...(params?.refuseFork
      ? {
          sessionCapabilities: () => ({
            refusedSessionOptions: {
              fork: "Whole-session fork unsupported in test runtime",
            },
          }),
        }
      : {}),
    ...(params?.accountUsage ? { accountUsage: params.accountUsage } : {}),
    session: async (_installation: unknown, options: SessionOptions): Promise<OarSession> => {
      const sessionId =
        options.fork !== undefined
          ? `native_fork_${crypto.randomUUID()}`
          : options.resume || `native_${crypto.randomUUID()}`;
      const rawRecords: RawEvent[] = [];
      const eventObservers = new Set<(e: OarEvent) => void>();
      const rawObservers = new Set<(r: RawEvent) => void>();
      let seq = 0;
      let currentSessionUsageTotal: TokenTotals | null = null;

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
        model: () => ({ value: null, seq: -1 }),
        effort: () => ({ value: null, seq: -1 }),
        serviceTier: () => ({ value: null, seq: -1 }),
        usage: () => ({ value: { total: currentSessionUsageTotal }, seq }),
        contextUsage: () => ({ value: null, seq: -1 }),
        status: () => ({ value: { kind: "idle" as const }, seq: -1 }),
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

          const plan = params?.onPrompt?.(input, turnIndex++, options) ?? {
            events: [{ kind: "text_delta", text: `reply:${input}` }],
            outcome: { kind: "completed" as const },
          };
          if (plan.sessionUsageTotal !== undefined) {
            currentSessionUsageTotal = plan.sessionUsageTotal;
          }

          void (async () => {
            await Promise.resolve();
            if (plan.events && plan.events.length > 0) {
              for (const ev of plan.events) {
                emitFrame([ev]);
              }
            }
            emitFrame([{ kind: "turn_ended", outcome: plan.outcome ?? { kind: "completed" } }]);
          })();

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
        dispose: async () => {},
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
) {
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
    resolveHostApiKey: () => null,
  });

  const sessionUpdates: SessionNotification[] = [];
  const quotaNotifications: Array<{ pools: QuotaPool[] }> = [];

  const acpClientApp = createAcpClientApp({ name: "acp-usage-quota-test" })
    .onNotification("session/update", async ({ params }) => {
      sessionUpdates.push(params);
    })
    .onNotification("quota/status_update", async ({ params }) => {
      quotaNotifications.push(params);
    });

  const clientStream = ndJsonStream(
    Writable.toWeb(clientWritable) as unknown as WritableStream<Uint8Array>,
    Readable.toWeb(clientReadable) as unknown as ReadableStream<Uint8Array>,
  );
  const clientConn = acpClientApp.connect(clientStream);

  const initRes = await clientConn.agent.request("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: "usage-quota-test", version: "1" },
  });

  return {
    initRes,
    clientConn: clientConn.agent,
    gateway,
    sessionUpdates,
    quotaNotifications,
    close: async () => {
      clientWritable.end();
      await gateway.dispose();
    },
  };
}

describe("formatIsoDuration", () => {
  it("formats exact days, hours, minutes, and seconds", () => {
    expect(formatIsoDuration(86_400_000)).toBe("P1D");
    expect(formatIsoDuration(7 * 86_400_000)).toBe("P7D");
    expect(formatIsoDuration(5 * 3_600_000)).toBe("PT5H");
    expect(formatIsoDuration(3_600_000)).toBe("PT1H");
    expect(formatIsoDuration(15 * 60_000)).toBe("PT15M");
    expect(formatIsoDuration(90_000)).toBe("PT90S");
    expect(formatIsoDuration(45_400)).toBe("PT45S");
    expect(formatIsoDuration(45_600)).toBe("PT46S");
    expect(formatIsoDuration(100)).toBe("PT1S");
  });

  it("returns undefined for non-positive and non-finite inputs", () => {
    expect(formatIsoDuration(0)).toBeUndefined();
    expect(formatIsoDuration(-1000)).toBeUndefined();
    expect(formatIsoDuration(Number.NaN)).toBeUndefined();
    expect(formatIsoDuration(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(formatIsoDuration(Number.NEGATIVE_INFINITY)).toBeUndefined();
  });
});

describe("translateOarEventToAcpUpdates (usage)", () => {
  it("emits usage_update with rounded and clamped values for valid context", () => {
    expect(
      translateOarEventToAcpUpdates(
        makeUsageEvent({
          context: { tokens: 1234.4, contextWindow: 200_000.6, percent: 0.6 },
        }),
      ),
    ).toEqual([
      {
        sessionUpdate: "usage_update",
        used: 1234,
        size: 200_001,
      },
    ]);

    expect(
      translateOarEventToAcpUpdates(
        makeUsageEvent({
          context: { tokens: -5, contextWindow: 1000, percent: 0 },
        }),
      ),
    ).toEqual([
      {
        sessionUpdate: "usage_update",
        used: 0,
        size: 1000,
      },
    ]);

    expect(
      translateOarEventToAcpUpdates(
        makeUsageEvent({
          context: { tokens: 0.4, contextWindow: 0.4, percent: 100 },
        }),
      ),
    ).toEqual([
      {
        sessionUpdate: "usage_update",
        used: 0,
        size: 1,
      },
    ]);
  });

  it("returns empty array when context or contextWindow is missing, zero, negative, or non-finite", () => {
    expect(translateOarEventToAcpUpdates(makeUsageEvent({}))).toEqual([]);
    expect(
      translateOarEventToAcpUpdates(
        makeUsageEvent({ context: { tokens: 100 } as unknown as ContextUsage }),
      ),
    ).toEqual([]);
    expect(
      translateOarEventToAcpUpdates(
        makeUsageEvent({ context: { tokens: 100, contextWindow: 0, percent: 0 } }),
      ),
    ).toEqual([]);
    expect(
      translateOarEventToAcpUpdates(
        makeUsageEvent({ context: { tokens: 100, contextWindow: -10, percent: 0 } }),
      ),
    ).toEqual([]);
    expect(
      translateOarEventToAcpUpdates(
        makeUsageEvent({ context: { tokens: Number.NaN, contextWindow: 1000, percent: 0 } }),
      ),
    ).toEqual([]);
    expect(
      translateOarEventToAcpUpdates(
        makeUsageEvent({
          context: { tokens: Number.POSITIVE_INFINITY, contextWindow: 1000, percent: 0 },
        }),
      ),
    ).toEqual([]);
    expect(
      translateOarEventToAcpUpdates(
        makeUsageEvent({ context: { tokens: 100, contextWindow: Number.NaN, percent: 0 } }),
      ),
    ).toEqual([]);
    expect(
      translateOarEventToAcpUpdates(
        makeUsageEvent({
          context: { tokens: 100, contextWindow: Number.POSITIVE_INFINITY, percent: 0 },
        }),
      ),
    ).toEqual([]);
  });
});

describe("translateOarTokenTotalsToAcpUsage", () => {
  it("computes totalTokens as input + output without double-counting cache or reasoning tokens", () => {
    const usage = translateOarTokenTotalsToAcpUsage({
      input: 1000.4,
      output: 500.6,
      cacheRead: 700.2,
      cacheWrite: 150.8,
      reasoning: 200.4,
    });
    expect(usage).toEqual({
      totalTokens: 1501,
      inputTokens: 1000,
      outputTokens: 501,
      thoughtTokens: 200,
      cachedReadTokens: 700,
      cachedWriteTokens: 151,
    });
  });

  it("omits undefined or non-finite optional fields and preserves explicit zero", () => {
    const minimal = translateOarTokenTotalsToAcpUsage({
      input: 120,
      output: 30,
    });
    expect(minimal).toEqual({
      totalTokens: 150,
      inputTokens: 120,
      outputTokens: 30,
    });
    expect(Object.keys(minimal).sort()).toEqual(["inputTokens", "outputTokens", "totalTokens"]);
    expect("thoughtTokens" in minimal).toBe(false);
    expect("cachedReadTokens" in minimal).toBe(false);
    expect("cachedWriteTokens" in minimal).toBe(false);

    const nonFiniteAndZero = translateOarTokenTotalsToAcpUsage({
      input: -10,
      output: -5,
      reasoning: Number.NaN,
      cacheRead: Number.POSITIVE_INFINITY,
      cacheWrite: 0,
    });
    expect(nonFiniteAndZero).toEqual({
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedWriteTokens: 0,
    });
    expect("thoughtTokens" in nonFiniteAndZero).toBe(false);
    expect("cachedReadTokens" in nonFiniteAndZero).toBe(false);
  });
});

describe("translateAccountUsageToQuotaPools", () => {
  it("maps available snapshots, window thresholds, clamping, rateLimited, and credits", () => {
    const reset5h = utcInstantFromDate(new Date("2026-12-26T15:00:00.000Z"))!;
    const pools = translateAccountUsageToQuotaPools("claude", {
      kind: "available",
      plan: "Pro",
      rateLimited: false,
      windows: [
        {
          id: "five_hour",
          label: "5-hour window",
          usedRatio: 0.5,
          durationMs: 5 * 3_600_000,
          resetsAt: reset5h,
          scope: { kind: "account" },
        },
        {
          label: "Almost warning",
          usedRatio: 0.799,
        },
        {
          id: "weekly",
          label: "Weekly",
          usedRatio: 0.8,
          durationMs: 7 * 86_400_000,
          scope: { kind: "model", name: "Opus" },
        },
        {
          id: "cap_hit",
          label: "Cap hit",
          usedRatio: 1,
        },
        {
          id: "over_limit",
          label: "Over limit",
          usedRatio: 1.25,
        },
        {
          id: "neg_ratio",
          label: "Negative ratio",
          usedRatio: -0.2,
        },
      ],
      credits: {
        available: true,
        unlimited: false,
        balance: "12.50",
      },
    });

    expect(pools).toEqual([
      {
        poolId: "claude",
        label: "claude (Pro)",
        state: "available",
        meters: [
          {
            meterId: "five_hour",
            label: "5-hour window",
            usedPercent: 50,
            status: "ok",
            window: "PT5H",
            resetsAt: reset5h,
            _meta: { scope: { kind: "account" } },
          },
          {
            meterId: "window_1",
            label: "Almost warning",
            usedPercent: 79.9,
            status: "ok",
          },
          {
            meterId: "weekly",
            label: "Weekly",
            usedPercent: 80,
            status: "warning",
            window: "P7D",
            _meta: { scope: { kind: "model", name: "Opus" } },
          },
          {
            meterId: "cap_hit",
            label: "Cap hit",
            usedPercent: 100,
            status: "exceeded",
          },
          {
            meterId: "over_limit",
            label: "Over limit",
            usedPercent: 100,
            status: "exceeded",
          },
          {
            meterId: "neg_ratio",
            label: "Negative ratio",
            usedPercent: 0,
            status: "ok",
          },
          {
            meterId: "credits",
            label: "Credits",
            status: "ok",
            _meta: { unlimited: false, balance: "12.50" },
          },
        ],
      },
    ]);

    const rateLimitedPools = translateAccountUsageToQuotaPools("codex", {
      kind: "available",
      rateLimited: true,
      windows: [{ id: "5h", label: "5h", usedRatio: 1 }],
      credits: { available: false },
    });
    expect(rateLimitedPools).toEqual([
      {
        poolId: "codex",
        label: "codex",
        state: "exhausted",
        meters: [{ meterId: "5h", label: "5h", usedPercent: 100, status: "exceeded" }],
      },
    ]);
  });

  it("maps non-available snapshots to unavailable pools with kind and optional reason", () => {
    expect(
      translateAccountUsageToQuotaPools("claude", {
        kind: "unavailable",
        reason: "access_token_expired",
      }),
    ).toEqual([
      {
        poolId: "claude",
        label: "claude",
        state: "unavailable",
        meters: [],
        _meta: { kind: "unavailable", reason: "access_token_expired" },
      },
    ]);

    expect(
      translateAccountUsageToQuotaPools("codex", {
        kind: "reauth_required",
        reason: "credentials_missing",
      }),
    ).toEqual([
      {
        poolId: "codex",
        label: "codex",
        state: "unavailable",
        meters: [],
        _meta: { kind: "reauth_required", reason: "credentials_missing" },
      },
    ]);

    expect(
      translateAccountUsageToQuotaPools("dsh", {
        kind: "unsupported",
      }),
    ).toEqual([
      {
        poolId: "dsh",
        label: "dsh",
        state: "unavailable",
        meters: [],
        _meta: { kind: "unsupported" },
      },
    ]);
  });

  it("never leaks email, displayName, or lastAccount anywhere in JSON output", () => {
    const snapshots: AccountUsageSnapshot[] = [
      {
        kind: "available",
        plan: "Max",
        email: "secret-alice@private.example",
        displayName: "Alice Secret",
        rateLimited: false,
        windows: [{ id: "w", label: "Window", usedRatio: 0.25 }],
      },
      {
        kind: "unavailable",
        reason: "access_token_expired",
        lastAccount: {
          email: "expired-bob@private.example",
          displayName: "Bob Private",
        },
      },
      {
        kind: "reauth_required",
        reason: "credentials_rejected",
        lastAccount: {
          email: "reauth-carol@private.example",
          displayName: "Carol Hidden",
        },
      },
    ];

    for (const snapshot of snapshots) {
      const json = JSON.stringify(translateAccountUsageToQuotaPools("agent", snapshot));
      expect(json).not.toContain("email");
      expect(json).not.toContain("displayName");
      expect(json).not.toContain("lastAccount");
      expect(json).not.toContain("secret-alice@private.example");
      expect(json).not.toContain("Alice Secret");
      expect(json).not.toContain("expired-bob@private.example");
      expect(json).not.toContain("Bob Private");
      expect(json).not.toContain("reauth-carol@private.example");
      expect(json).not.toContain("Carol Hidden");
    }
  });
});

describe("copyAcpSessionEvents", () => {
  it("strips usage_update when excludeUsageUpdates is true while preserving other events and malformed JSON", () => {
    const { dbCtx, user } = createTestDbAndUser();
    const base = { userId: user.id, agentId: "claude", cwd: "/tmp", placement: "outside" as const };
    createAcpSession(dbCtx.db, { id: "src", ...base });
    createAcpSession(dbCtx.db, { id: "dst-filtered", ...base });
    createAcpSession(dbCtx.db, { id: "dst-all", ...base });

    appendAcpSessionEvent(dbCtx.db, {
      sessionId: "src",
      seq: 0,
      update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hi" } },
    });
    appendAcpSessionEvent(dbCtx.db, {
      sessionId: "src",
      seq: 1,
      update: { sessionUpdate: "usage_update", used: 100, size: 1000 },
    });
    appendAcpSessionEvent(dbCtx.db, {
      sessionId: "src",
      seq: 2,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } },
    });
    dbCtx.db
      .insert(acpSessionEvents)
      .values({
        sessionId: "src",
        seq: 3,
        eventJson: "{not-valid-json",
        createdAt: new Date(),
      })
      .run();
    appendAcpSessionEvent(dbCtx.db, {
      sessionId: "src",
      seq: 4,
      update: { sessionUpdate: "usage_update", used: 250, size: 1000 },
    });

    copyAcpSessionEvents(dbCtx.db, "src", "dst-filtered", { excludeUsageUpdates: true });
    copyAcpSessionEvents(dbCtx.db, "src", "dst-all");

    const filteredRows = dbCtx.db
      .select({ seq: acpSessionEvents.seq, eventJson: acpSessionEvents.eventJson })
      .from(acpSessionEvents)
      .where(eq(acpSessionEvents.sessionId, "dst-filtered"))
      .orderBy(asc(acpSessionEvents.seq))
      .all();
    expect(filteredRows.map((r) => r.seq)).toEqual([0, 2, 3]);
    expect(filteredRows[2]?.eventJson).toBe("{not-valid-json");

    const allRows = dbCtx.db
      .select({ seq: acpSessionEvents.seq, eventJson: acpSessionEvents.eventJson })
      .from(acpSessionEvents)
      .where(eq(acpSessionEvents.sessionId, "dst-all"))
      .orderBy(asc(acpSessionEvents.seq))
      .all();
    expect(allRows.map((r) => r.seq)).toEqual([0, 1, 2, 3, 4]);
    expect(allRows[3]?.eventJson).toBe("{not-valid-json");

    dbCtx.sqlite.close();
  });
});

describe("gateway E2E: usage and quota", () => {
  it("advertises agentCapabilities.quota only when runtime.accountUsage exists", async () => {
    const withQuota = createUsageQuotaMockRuntime({
      id: "with-quota",
      accountUsage: async () => ({ kind: "available", rateLimited: false, windows: [] }),
    });
    const withoutQuota = createUsageQuotaMockRuntime({ id: "without-quota" });

    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-quota-cap-");
    const c1 = await connectAcpClient(withQuota, dbCtx, user, dataDir);
    const c2 = await connectAcpClient(withoutQuota, dbCtx, user, dataDir);
    try {
      expect(c1.initRes.agentCapabilities?.quota).toEqual({});
      expect(c2.initRes.agentCapabilities?.quota).toBeUndefined();
      expect(await c2.clientConn.request("quota/status", {})).toEqual({ pools: [] });
    } finally {
      await c1.close();
      await c2.close();
      dbCtx.sqlite.close();
    }
  });

  it("caches quota/status for 30s, never leaks PII, and does not poison cache on error", async () => {
    let calls = 0;
    let shouldThrow = false;
    const resetAt = utcInstantFromDate(new Date("2026-12-26T16:00:00.000Z"))!;
    const runtime = createUsageQuotaMockRuntime({
      id: "quota-cache-agent",
      accountUsage: async () => {
        calls++;
        if (shouldThrow) {
          throw new Error("transient upstream outage");
        }
        return {
          kind: "available",
          plan: "Pro",
          email: "hidden@example.com",
          displayName: "Hidden User",
          rateLimited: false,
          windows: [{ id: "5h", label: "5-hour", usedRatio: 0.42, resetsAt: resetAt }],
        };
      },
    });

    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-quota-cache-");

    // Verify throw first does not crash or poison cache.
    shouldThrow = true;
    const conn = await connectAcpClient(runtime, dbCtx, user, dataDir);
    try {
      const errRes = await conn.clientConn.request("quota/status", {});
      expect(calls).toBe(1);
      expect(errRes.pools).toEqual([
        {
          poolId: "quota-cache-agent",
          label: "quota-cache-agent",
          state: "unavailable",
          meters: [],
          _meta: { kind: "error", reason: "transient upstream outage" },
        },
      ]);

      // Recovery call hits accountUsage again and populates cache.
      shouldThrow = false;
      const firstOk = await conn.clientConn.request("quota/status", {});
      const secondOk = await conn.clientConn.request("quota/status", {});
      expect(calls).toBe(2);
      expect(secondOk).toEqual(firstOk);
      const serialized = JSON.stringify(firstOk);
      expect(serialized).not.toContain("email");
      expect(serialized).not.toContain("displayName");
      expect(serialized).not.toContain("hidden@example.com");
      expect(serialized).not.toContain("Hidden User");
      expect(firstOk.pools[0]?.meters[0]).toMatchObject({
        meterId: "5h",
        usedPercent: 42,
        status: "ok",
        resetsAt: resetAt,
      });
    } finally {
      await conn.close();
      dbCtx.sqlite.close();
    }
  });

  it("streams usage_update, returns PromptResponse.usage without double-counting, and falls back to session.usage()", async () => {
    const runtime = createUsageQuotaMockRuntime({
      id: "usage-prompt-agent",
      onPrompt: (_input, turnIndex) => {
        if (turnIndex === 0) {
          return {
            events: [
              { kind: "text_delta", text: "turn 1" },
              {
                kind: "usage",
                usage: {
                  context: { tokens: 4000, contextWindow: 128_000 },
                  tokens: {
                    input: 3000,
                    output: 1000,
                    cacheRead: 2000,
                    cacheWrite: 500,
                    reasoning: 400,
                  },
                },
              },
            ],
            sessionUsageTotal: { input: 9999, output: 9999 },
          };
        }
        return {
          events: [{ kind: "text_delta", text: "turn 2" }],
          sessionUsageTotal: { input: 4200, output: 1300, cacheRead: 1000 },
        };
      },
    });

    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-usage-prompt-");
    const conn = await connectAcpClient(runtime, dbCtx, user, dataDir);
    try {
      const { sessionId } = await conn.clientConn.request("session/new", {
        cwd: dataDir,
        mcpServers: [],
      });

      const res1 = await conn.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "first" }],
      });
      expect(res1.stopReason).toBe("end_turn");
      expect(res1.usage).toEqual({
        totalTokens: 4000,
        inputTokens: 3000,
        outputTokens: 1000,
        thoughtTokens: 400,
        cachedReadTokens: 2000,
        cachedWriteTokens: 500,
      });
      expect(
        conn.sessionUpdates.filter((u) => u.update.sessionUpdate === "usage_update").map((u) => u.update),
      ).toEqual([{ sessionUpdate: "usage_update", used: 4000, size: 128_000 }]);

      // Second turn omits usage event -> falls back to liveOarSession.usage().value.total.
      const res2 = await conn.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "second" }],
      });
      expect(res2.stopReason).toBe("end_turn");
      expect(res2.usage).toEqual({
        totalTokens: 5500,
        inputTokens: 4200,
        outputTokens: 1300,
        cachedReadTokens: 1000,
      });
    } finally {
      await conn.close();
      dbCtx.sqlite.close();
    }
  });

  it("maps quota failure to JSON-RPC -32003, invalidates cache, and emits quota/status_update", async () => {
    const resetsAt = utcInstantFromDate(new Date("2026-12-26T18:00:00.000Z"))!;
    let quotaCalls = 0;
    const runtime = createUsageQuotaMockRuntime({
      id: "quota-fail-agent",
      accountUsage: async () => {
        quotaCalls++;
        return {
          kind: "available",
          rateLimited: quotaCalls > 1,
          windows: [
            {
              id: "5h",
              label: "5h",
              usedRatio: quotaCalls > 1 ? 1 : 0.2,
              resetsAt,
            },
          ],
        };
      },
      onPrompt: () => ({
        outcome: {
          kind: "failed",
          failure: "quota",
          reason: "Five-hour limit reached",
          resetsAt,
          rateLimitType: "five_hour",
        },
      }),
    });

    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-quota-fail-");
    const conn = await connectAcpClient(runtime, dbCtx, user, dataDir);
    try {
      const initial = await conn.clientConn.request("quota/status", {});
      expect(quotaCalls).toBe(1);
      expect(initial.pools[0]?.state).toBe("available");

      const { sessionId } = await conn.clientConn.request("session/new", {
        cwd: dataDir,
        mcpServers: [],
      });

      let caught: unknown;
      try {
        await conn.clientConn.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "trigger quota" }],
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(RequestError);
      const rpcErr = caught as RequestError;
      expect(rpcErr.code).toBe(-32003);
      expect(rpcErr.message).toBe("Five-hour limit reached");
      expect(rpcErr.data).toEqual({
        poolId: "quota-fail-agent",
        resetsAt,
        rateLimitType: "five_hour",
      });

      // Cache must have been invalidated and refreshed for the notification.
      expect(quotaCalls).toBe(2);
      expect(conn.quotaNotifications).toHaveLength(1);
      expect(conn.quotaNotifications[0]?.pools[0]?.state).toBe("exhausted");
      expect(conn.quotaNotifications[0]?.pools[0]?.meters[0]?.status).toBe("exceeded");
    } finally {
      await conn.close();
      dbCtx.sqlite.close();
    }
  });

  it("coalesces multiple usage_update rows on session/load while preserving order of other updates", async () => {
    const runtime = createUsageQuotaMockRuntime({ id: "load-coalesce-agent" });
    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-load-coalesce-");

    createAcpSession(dbCtx.db, {
      id: "sess-coalesce",
      userId: user.id,
      agentId: runtime.id,
      cwd: dataDir,
      placement: "outside",
    });
    const rows: SessionUpdate[] = [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "q1" } },
      { sessionUpdate: "usage_update", used: 100, size: 1000 },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a1" } },
      { sessionUpdate: "usage_update", used: 300, size: 1000 },
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "q2" } },
      { sessionUpdate: "usage_update", used: 550, size: 1000 },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a2" } },
    ];
    rows.forEach((update, seq) => {
      appendAcpSessionEvent(dbCtx.db, { sessionId: "sess-coalesce", seq, update });
    });

    const conn = await connectAcpClient(runtime, dbCtx, user, dataDir);
    try {
      await conn.clientConn.request("session/load", {
        sessionId: "sess-coalesce",
        cwd: dataDir,
        mcpServers: [],
      });

      const replayed = conn.sessionUpdates
        .filter((u) => u.sessionId === "sess-coalesce")
        .map((u) => u.update);
      expect(replayed).toEqual([
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "q1" } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a1" } },
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "q2" } },
        { sessionUpdate: "usage_update", used: 550, size: 1000 },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a2" } },
      ]);
    } finally {
      await conn.close();
      dbCtx.sqlite.close();
    }
  });

  it("strips parent usage_update rows on text fork and retains them on native fork", async () => {
    const turnWithUsage = (): MockTurnPlan => ({
      events: [
        { kind: "text_delta", text: "saved answer" },
        {
          kind: "usage",
          usage: {
            context: { tokens: 750, contextWindow: 10_000 },
            tokens: { input: 500, output: 250 },
          },
        },
      ],
    });

    const textForkRuntime = createUsageQuotaMockRuntime({
      id: "text-fork-agent",
      refuseFork: true,
      onPrompt: turnWithUsage,
    });
    const nativeForkRuntime = createUsageQuotaMockRuntime({
      id: "native-fork-agent",
      refuseFork: false,
      onPrompt: turnWithUsage,
    });

    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-fork-usage-");
    const textConn = await connectAcpClient(textForkRuntime, dbCtx, user, dataDir);
    const nativeConn = await connectAcpClient(nativeForkRuntime, dbCtx, user, dataDir);
    try {
      // Text fork
      const textParent = await textConn.clientConn.request("session/new", {
        cwd: dataDir,
        mcpServers: [],
      });
      await textConn.clientConn.request("session/prompt", {
        sessionId: textParent.sessionId,
        prompt: [{ type: "text", text: "hello" }],
      });
      const textChild = await textConn.clientConn.request("session/fork", {
        sessionId: textParent.sessionId,
        cwd: dataDir,
      });
      expect(textChild._meta?.["agent-share/forkMode"]).toBe("text");
      const textChildEvents = getAcpSessionEvents(dbCtx.db, textChild.sessionId);
      expect(textChildEvents.some((e) => e.sessionUpdate === "usage_update")).toBe(false);
      expect(textChildEvents.some((e) => e.sessionUpdate === "agent_message_chunk")).toBe(true);

      // Native fork
      const nativeParent = await nativeConn.clientConn.request("session/new", {
        cwd: dataDir,
        mcpServers: [],
      });
      await nativeConn.clientConn.request("session/prompt", {
        sessionId: nativeParent.sessionId,
        prompt: [{ type: "text", text: "hello" }],
      });
      const nativeChild = await nativeConn.clientConn.request("session/fork", {
        sessionId: nativeParent.sessionId,
        cwd: dataDir,
      });
      expect(nativeChild._meta?.["agent-share/forkMode"]).toBe("native");
      const nativeChildEvents = getAcpSessionEvents(dbCtx.db, nativeChild.sessionId);
      expect(nativeChildEvents.filter((e) => e.sessionUpdate === "usage_update")).toEqual([
        { sessionUpdate: "usage_update", used: 750, size: 10_000 },
      ]);
    } finally {
      await textConn.close();
      await nativeConn.close();
      dbCtx.sqlite.close();
    }
  });
});
