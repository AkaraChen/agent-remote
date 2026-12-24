import { afterEach, describe, expect, it } from "bun:test";
import { spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { z } from "zod";
import { createAuth } from "../../agent-remote/src/auth/index.ts";
import { openDatabase } from "../../agent-remote/src/db/index.ts";
import {
  createBunWsSshBridge,
  startSshGatewayServer,
  type SshGatewayServer,
  type StartSshGatewayOptions,
  type WsSshSocketData,
} from "../../agent-remote/src/ssh/index.ts";
import {
  createAgentRemotePlugin,
  type CordisEntryLike,
  type DshPluginContext,
} from "../src/index.ts";
import {
  P2P_WS_CHUNK_BYTES,
  type DshHarnessRemoteClientServiceLike,
  type DshRemoteHandleLike,
} from "../src/host/p2p-loopback-bridge.ts";

const LOOPBACK_MAX_WS_BYTES = 256 * 1024;
const LOOPBACK_MAX_QUEUE_BYTES = 1024 * 1024;
const LOOPBACK_MAX_QUEUE_MESSAGES = 256;

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Exact `.strict()` Zod schema mirroring `liguobao/ds-harness-remote@0.6.13`
 * `packages/protocol/src/loopback.ts`. Any extra/missing field throws immediately.
 */
const LoopbackRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("describe") }).strict(),
  z
    .object({
      op: z.literal("ws.open"),
      id: z.string().min(1),
      port: z.number().int().min(1024).max(65535),
      path: z.string().startsWith("/"),
      headers: z.array(z.tuple([z.string(), z.string()])),
      protocols: z.array(z.string()),
    })
    .strict(),
  z
    .object({
      op: z.literal("ws.send"),
      id: z.string().min(1),
      data: z.string().regex(BASE64_RE),
      binary: z.boolean(),
    })
    .strict(),
  z
    .object({
      op: z.literal("ws.read"),
      id: z.string().min(1),
    })
    .strict(),
  z
    .object({
      op: z.literal("close"),
      id: z.string().min(1),
    })
    .strict(),
]);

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
 * Creates an executable shim script that launches `bun run packages/agent-remote/src/cli/index.ts`
 * so `dsh-plugin` can run `remote-agents` and `connect` without needing a precompiled binary.
 */
function createAgentRemoteCliShim(dir: string): string {
  const cliEntry = path.resolve(
    import.meta.dirname,
    "../../agent-remote/src/cli/index.ts",
  );
  const bunBin = process.execPath;
  const shimPath = path.join(dir, "agent-remote-shim.sh");
  fs.writeFileSync(
    shimPath,
    `#!/bin/sh\nexec ${JSON.stringify(bunBin)} run ${JSON.stringify(cliEntry)} "$@"\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(shimPath, 0o755);
  return shimPath;
}

type GatewayRuntime = NonNullable<StartSshGatewayOptions["runtimes"]>[number];

function createEchoLargePayloadRuntime(id = "p2p-test-agent"): GatewayRuntime {
  return {
    id,
    brand: { name: id },
    installation: async () => ({
      kind: "available" as const,
      via: "bundled" as const,
    }),
    session: async () => {
      const sessionId = `p2p_session_${crypto.randomUUID()}`;
      const rawRecords: unknown[] = [];
      const eventObservers = new Set<(e: unknown) => void>();
      const rawObservers = new Set<(r: unknown) => void>();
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
        };
        rawRecords.push(frame);
        for (const obs of rawObservers) obs(frame);
        for (const ev of events) {
          const full = {
            ...ev,
            sessionId,
            agentPath: [],
            seq: currentSeq,
            receivedAt: now,
          };
          for (const obs of eventObservers) obs(full);
        }
      };

      return {
        id: sessionId,
        placement: "in_process" as const,
        capabilities: {
          queue: { durable: false },
          attribution: "none" as const,
          images: false,
        },
        events(observer: (e: unknown) => void) {
          eventObservers.add(observer);
          return () => {
            eventObservers.delete(observer);
          };
        },
        rawEvents(observer: (r: unknown) => void) {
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
          return {
            kind: "accepted" as const,
            seq: reqSeq,
            requestId,
            request: {
              kind: "request",
              id: requestId,
              direction: "toRuntime",
              sessionId,
              agentPath: [],
              seq: reqSeq,
              receivedAt: Date.now(),
              body: { kind: "abort" },
            },
            response: {
              kind: "response",
              requestId,
              sessionId,
              agentPath: [],
              seq: resSeq,
              receivedAt: Date.now(),
              body: { kind: "accepted" },
            },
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
          };
          const resRec = {
            kind: "response",
            requestId,
            sessionId,
            agentPath: [],
            seq: resSeq,
            receivedAt: Date.now(),
            body: { kind: "accepted" },
          };
          rawRecords.push(reqRec, resRec);
          for (const obs of rawObservers) {
            obs(reqRec);
            obs(resRec);
          }

          void Promise.resolve().then(() => {
            emitFrame([
              {
                kind: "text_delta",
                text: JSON.stringify({
                  receivedLength: input.length,
                  head: input.slice(0, 16),
                  tail: input.slice(-16),
                }),
              },
              { kind: "turn_ended", outcome: { kind: "completed" } },
            ]);
          });

          return {
            kind: "accepted" as const,
            seq: reqSeq,
            requestId,
            request: reqRec,
            response: resRec,
          };
        },
      };
    },
  } as unknown as GatewayRuntime;
}

/**
 * Simulates real `liguobao/ds-harness-remote@0.6.13` `LoopbackHost` + `ClientModeRuntime`
 * using Bun's built-in global `WebSocket` (zero `ws` package), strictly enforcing:
 * - `ConnectedRemote = { target: { deviceId, name }, client: { rpc(method, payload, signal) } }`
 * - Zod `.strict()` `LoopbackRequestSchema` on every `loopback.call`
 * - `LOOPBACK_MAX_WS_BYTES = 256 KiB` per `ws.send`, `<= 1 MiB` / `< 256` queue limits
 * - Bare `AbortSignal` parameter checks on `acquireBorrowRemote`, `withToolRemote`, `discoverToolWebServices`, and `client.rpc`
 * - Exact `ConnectedRemote` object reference lease tracking in `releaseBorrowRemote(remote)`
 */
function createStrictMockDshRemoteClient(params: {
  deviceId: string;
  deviceName: string;
  getAllowedPorts: () => number[];
}) {
  const activeLeaseSet = new Set<DshRemoteHandleLike>();
  let totalAcquires = 0;
  let totalReleases = 0;
  let describeCalls = 0;
  let maxObservedSendBytes = 0;

  interface OpenWsState {
    ws: WebSocket;
    queue: Array<{ data: string; binary: boolean; byteLength: number }>;
    queuedBytes: number;
    closed: boolean;
    waiters: Array<() => void>;
  }

  const handles = new Map<string, OpenWsState>();

  const wake = (state: OpenWsState) => {
    while (state.waiters.length > 0) {
      state.waiters.shift()!();
    }
  };

  const createConnectedRemote = (): DshRemoteHandleLike => ({
    target: {
      deviceId: params.deviceId,
      name: params.deviceName,
    },
    client: {
      async rpc<T = unknown>(
        method: string,
        payload?: unknown,
        signal?: AbortSignal,
      ): Promise<T> {
        if (signal !== undefined && !(signal instanceof AbortSignal)) {
          throw new TypeError("client.rpc 3rd argument must be a bare AbortSignal");
        }
        if (method !== "loopback.call") {
          throw new Error(`Unexpected RPC method: ${method}`);
        }

        const parsed = LoopbackRequestSchema.parse(payload);

        if (parsed.op === "describe") {
          describeCalls += 1;
          return { ports: [...params.getAllowedPorts()] } as T;
        }

        if (parsed.op === "ws.open") {
          const allowed = params.getAllowedPorts();
          if (!allowed.includes(parsed.port)) {
            throw new Error(`Loopback port ${parsed.port} is not in loopback.ports`);
          }
          if (handles.has(parsed.id)) {
            throw new Error(`Duplicate loopback handle id: ${parsed.id}`);
          }
          const ws = new WebSocket(`ws://127.0.0.1:${parsed.port}${parsed.path}`);
          ws.binaryType = "arraybuffer";
          const state: OpenWsState = {
            ws,
            queue: [],
            queuedBytes: 0,
            closed: false,
            waiters: [],
          };

          ws.addEventListener("message", (event) => {
            const raw = event.data;
            let buf: Buffer;
            let binary = true;
            if (raw instanceof ArrayBuffer) {
              buf = Buffer.from(raw);
            } else if (ArrayBuffer.isView(raw)) {
              buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
            } else {
              buf = Buffer.from(String(raw), "utf8");
              binary = false;
            }
            if (buf.byteLength > LOOPBACK_MAX_WS_BYTES) {
              state.closed = true;
              ws.close(1009, "Frame exceeds 256 KiB limit");
              wake(state);
              return;
            }
            if (
              state.queue.length >= LOOPBACK_MAX_QUEUE_MESSAGES ||
              state.queuedBytes + buf.byteLength > LOOPBACK_MAX_QUEUE_BYTES
            ) {
              state.closed = true;
              ws.close(1009, "Queue overflow (>1MiB or >=256 msgs)");
              wake(state);
              return;
            }
            state.queue.push({
              data: buf.toString("base64"),
              binary,
              byteLength: buf.byteLength,
            });
            state.queuedBytes += buf.byteLength;
            wake(state);
          });

          ws.addEventListener("close", () => {
            state.closed = true;
            wake(state);
          });
          ws.addEventListener("error", () => {
            state.closed = true;
            wake(state);
          });

          await new Promise<void>((resolve, reject) => {
            const onOpen = () => {
              cleanup();
              resolve();
            };
            const onErr = () => {
              cleanup();
              reject(new Error("Mock LoopbackHost failed to open local WS"));
            };
            const onClose = () => {
              cleanup();
              reject(new Error("Mock LoopbackHost WS closed during handshake"));
            };
            const cleanup = () => {
              ws.removeEventListener("open", onOpen);
              ws.removeEventListener("error", onErr);
              ws.removeEventListener("close", onClose);
            };
            ws.addEventListener("open", onOpen);
            ws.addEventListener("error", onErr);
            ws.addEventListener("close", onClose);
          });

          handles.set(parsed.id, state);
          return { protocol: "" } as T;
        }

        if (parsed.op === "ws.send") {
          const state = handles.get(parsed.id);
          if (!state || state.closed || state.ws.readyState !== WebSocket.OPEN) {
            throw new Error(`WebSocket handle ${parsed.id} is closed`);
          }
          const decoded = Buffer.from(parsed.data, "base64");
          if (decoded.byteLength > LOOPBACK_MAX_WS_BYTES) {
            throw new Error(
              `ws.send exceeded LOOPBACK_MAX_WS_BYTES (${decoded.byteLength} > ${LOOPBACK_MAX_WS_BYTES})`,
            );
          }
          if (decoded.byteLength > maxObservedSendBytes) {
            maxObservedSendBytes = decoded.byteLength;
          }
          const copy = new Uint8Array(decoded.byteLength);
          copy.set(decoded);
          state.ws.send(copy);
          return {} as T;
        }

        if (parsed.op === "ws.read") {
          const state = handles.get(parsed.id);
          if (!state) {
            return { messages: [], closed: true } as T;
          }
          while (state.queue.length === 0 && !state.closed) {
            if (signal?.aborted) {
              return { messages: [], closed: true } as T;
            }
            await new Promise<void>((resolve) => {
              const onAbort = () => resolve();
              signal?.addEventListener("abort", onAbort, { once: true });
              state.waiters.push(() => {
                signal?.removeEventListener("abort", onAbort);
                resolve();
              });
            });
          }
          const batch = state.queue.splice(0, state.queue.length);
          state.queuedBytes = 0;
          return {
            messages: batch.map((m) => ({ data: m.data, binary: m.binary })),
            closed: state.closed,
          } as T;
        }

        // parsed.op === "close"
        const state = handles.get(parsed.id);
        if (state) {
          handles.delete(parsed.id);
          state.closed = true;
          wake(state);
          if (
            state.ws.readyState === WebSocket.OPEN ||
            state.ws.readyState === WebSocket.CONNECTING
          ) {
            state.ws.close(1000);
          }
        }
        return {} as T;
      },
    },
  });

  const client: DshHarnessRemoteClientServiceLike = {
    async devices() {
      return [
        {
          id: params.deviceId,
          name: params.deviceName,
          online: true,
          platform: "linux",
        },
      ];
    },
    async withToolRemote<T>(
      targetDeviceId: string,
      signal: AbortSignal,
      query: (remote: DshRemoteHandleLike, activeSignal: AbortSignal) => Promise<T>,
    ): Promise<T> {
      if (!(signal instanceof AbortSignal)) {
        throw new TypeError("withToolRemote 2nd argument must be a bare AbortSignal");
      }
      if (targetDeviceId !== params.deviceId) {
        throw new Error(`Unknown device ${targetDeviceId}`);
      }
      const remote = createConnectedRemote();
      return await query(remote, signal);
    },
    async discoverToolWebServices(targetDeviceId: string, signal: AbortSignal) {
      if (!(signal instanceof AbortSignal)) {
        throw new TypeError(
          "discoverToolWebServices 2nd argument must be a bare AbortSignal",
        );
      }
      if (targetDeviceId !== params.deviceId) {
        return { ports: [] };
      }
      return { ports: [] };
    },
    activeRemote() {
      return undefined;
    },
    async acquireBorrowRemote(hostId: string, signal: AbortSignal) {
      if (!(signal instanceof AbortSignal)) {
        throw new TypeError(
          "acquireBorrowRemote 2nd argument must be a bare AbortSignal",
        );
      }
      signal.throwIfAborted();
      if (hostId !== params.deviceId) {
        throw new Error(`Unknown device ${hostId}`);
      }
      const remote = createConnectedRemote();
      activeLeaseSet.add(remote);
      totalAcquires += 1;
      return remote;
    },
    releaseBorrowRemote(remote: DshRemoteHandleLike) {
      if (!remote || typeof remote !== "object" || !activeLeaseSet.has(remote)) {
        throw new Error(
          `releaseBorrowRemote must receive the exact ConnectedRemote object reference (got ${typeof remote})`,
        );
      }
      activeLeaseSet.delete(remote);
      totalReleases += 1;
    },
  };

  return {
    client,
    stats: () => ({
      activeLeases: activeLeaseSet.size,
      totalAcquires,
      totalReleases,
      describeCalls,
      maxObservedSendBytes,
      openHandles: handles.size,
    }),
  };
}

describe("dsh-plugin ds-harness-remote P2P loopback.call E2E (strict upstream contract)", () => {
  it("hot-updates Host setLoopbackPorts, lists devices via loopback.call describe, spawns bare ACP entry with >300 KiB payload, keeps disabled P2P bridge closed, and cleanly releases borrow leases", async () => {
    const dshHome = createTempDir("dsh-p2p-home-");
    const dbDir = createTempDir("dsh-p2p-db-");
    const dataDir = createTempDir("dsh-p2p-data-");
    const shimDir = createTempDir("dsh-p2p-shim-");
    const workspaceDir = createTempDir("dsh-p2p-work-");
    const cliShim = createAgentRemoteCliShim(shimDir);

    const dbCtx = openDatabase(path.join(dbDir, "test.db"));
    const auth = createAuth({
      db: dbCtx.db,
      baseURL: "http://127.0.0.1:3000",
      trustedOrigins: ["http://127.0.0.1:3000"],
    });
    await auth.api.createUser({
      body: {
        name: "alice",
        email: "alice@example.com",
        password: "P2pSecretPassword123!",
        role: "user",
        data: { username: "alice", displayUsername: "alice", disabledAgents: "[]" },
      },
    });

    let sshServer: SshGatewayServer | null = null;
    let webServer: Bun.Server<WsSshSocketData> | null = null;

    try {
      sshServer = await startSshGatewayServer({
        db: dbCtx.db,
        host: "127.0.0.1",
        port: 0,
        dataDir,
        runtimes: [createEchoLargePayloadRuntime("p2p-test-agent")],
      });

      const wsBridge = createBunWsSshBridge({ sshServer });
      webServer = Bun.serve<WsSshSocketData>({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req, server) {
          const res = wsBridge.tryUpgrade(req, server);
          if (res !== false) return res;
          return new Response("Not Found", { status: 404 });
        },
        websocket: wsBridge.websocket,
      });

      const webPort = webServer.port!;
      let runtimeAllowedPorts: number[] = [];
      const setLoopbackPortsCalls: number[][] = [];

      const mockRemote = createStrictMockDshRemoteClient({
        deviceId: "dev-lab-gpu",
        deviceName: "Lab GPU Host",
        getAllowedPorts: () => runtimeAllowedPorts,
      });

      // Mock Cordis entries: @zaimokuza/dsh-acp-adapter AND ds-harness-remote
      const acpEntry: CordisEntryLike = {
        id: "dsh-acp-adapter",
        options: {
          id: "dsh-acp-adapter",
          name: "@zaimokuza/dsh-acp-adapter",
          config: { agents: {} },
        },
      };
      const dshRemoteEntry: CordisEntryLike = {
        id: "ds-harness-remote",
        options: {
          id: "ds-harness-remote",
          name: "ds-harness-remote",
          config: {
            loopback: { ports: [] },
          },
        },
      };

      const credentialsStore = new Map<string, string>();
      let describeSettingsCalls = 0;

      const ctx: DshPluginContext = {
        dshHome,
        credentials: {
          async resolve(ref) {
            const val = credentialsStore.get(ref);
            return val !== undefined ? { value: val } : undefined;
          },
          async set(ref, val) {
            credentialsStore.set(ref, val);
          },
          async unset(ref) {
            credentialsStore.delete(ref);
          },
        },
        configEditor: {
          entries() {
            return [acpEntry, dshRemoteEntry];
          },
          async edit(entry, updater) {
            const current = (entry.options.config ?? {}) as Record<string, unknown>;
            entry.options.config = updater(current as never) as Record<string, unknown>;
          },
        },
        settings: {
          async get() {
            return undefined;
          },
          describe() {
            describeSettingsCalls += 1;
            return {};
          },
        },
        get(key: string) {
          if (key === "dsHarnessRemoteClient") return mockRemote.client;
          if (key === "dsHarnessRemote") {
            return {
              setLoopbackPorts(ports: readonly number[]) {
                runtimeAllowedPorts = [...ports];
                setLoopbackPortsCalls.push([...ports]);
              },
              getLoopbackPorts() {
                return runtimeAllowedPorts;
              },
            };
          }
          return (ctx as Record<string, unknown>)[key];
        },
      };

      const controller = await createAgentRemotePlugin(ctx, {
        dshHome,
        initialConfig: {
          binaryPath: cliShim,
          localServer: {
            enabled: false,
            baseIp: "127.0.0.1",
            sshPort: 2222,
            webPort,
            exposeLocalRuntime: false,
            localTools: "client",
            preferSandboxPlacement: false,
          },
        },
        autoStart: true,
      });

      try {
        // 1. Verify dshRemoteHost & dshRemoteClient snapshot before allowing port
        const initialSnap = await controller.rpc.getState();
        expect(initialSnap.dshRemoteHost).toEqual({
          installed: true,
          loopbackPortAllowed: false,
        });
        expect(initialSnap.dshRemoteClient).toEqual({ available: true });

        // 2. allowLocalPortInDshRemote() writes loopback.ports, hot-updates setLoopbackPorts, and calls settings.describe()
        const afterAllow = await controller.rpc.allowLocalPortInDshRemote();
        expect(afterAllow.dshRemoteHost).toEqual({
          installed: true,
          loopbackPortAllowed: true,
        });
        expect(
          (dshRemoteEntry.options.config?.loopback as { ports: number[] }).ports,
        ).toEqual([webPort]);
        expect(setLoopbackPortsCalls).toEqual([[webPort]]);
        expect(describeSettingsCalls).toBeGreaterThanOrEqual(1);

        // Idempotent second call
        await controller.rpc.allowLocalPortInDshRemote();
        expect(
          (dshRemoteEntry.options.config?.loopback as { ports: number[] }).ports,
        ).toEqual([webPort]);

        // 3. listDshRemoteDevices() queries LoopbackHost via withToolRemote + loopback.call({ op: "describe" })
        const devices = await controller.rpc.listDshRemoteDevices();
        expect(devices).toEqual([
          {
            id: "dev-lab-gpu",
            name: "Lab GPU Host",
            online: true,
            platform: "linux",
            allowedPorts: [webPort],
          },
        ]);
        expect(mockRemote.stats().describeCalls).toBeGreaterThanOrEqual(1);

        // 4. Save P2P card + probe it over local bridge -> strict loopback.call -> real /api/ws-ssh
        await controller.rpc.saveRemoteServer({
          id: "lab-p2p",
          name: "Lab P2P",
          enabled: true,
          transport: "dsh-remote-p2p",
          host: "",
          dshRemoteDeviceId: "dev-lab-gpu",
          dshRemoteWebPort: webPort,
          username: "alice",
          authMode: "password",
          password: "P2pSecretPassword123!",
          tools: "sandbox",
          placement: "outside",
        });

        const probedSnap = await controller.rpc.probeRemoteServer("lab-p2p");
        const p2pCard = probedSnap.settings.remoteServers.find((c) => c.id === "lab-p2p");
        expect(p2pCard).toBeTruthy();
        expect(p2pCard!.fingerprint).toBe(sshServer.hostKeyFingerprint);
        expect(p2pCard!.agents.map((a) => a.id)).toContain("p2p-test-agent");

        // Verify 0600 clients/<id>.json exists and plugin-settings.json has ZERO plaintext password
        const clientCfgPath = controller.remoteServersManager.getCardClientConfigPath("lab-p2p");
        expect(fs.existsSync(clientCfgPath)).toBe(true);
        if (process.platform !== "win32") {
          expect(fs.statSync(clientCfgPath).mode & 0o777).toBe(0o600);
        }
        const settingsJsonRaw = fs.readFileSync(controller.settingsFilePath, "utf8");
        expect(settingsJsonRaw).not.toContain("P2pSecretPassword123!");

        // 5. Directly spawn the bare { command, args, env } synced to @zaimokuza/dsh-acp-adapter
        const syncedAgents = (acpEntry.options.config?.agents ?? {}) as Record<
          string,
          { name: string; command: string; args: string[]; env: Record<string, string> }
        >;
        const entry = syncedAgents["ar-lab-p2p-p2p-test-agent"];
        expect(entry).toBeTruthy();
        expect(JSON.stringify(entry)).not.toContain("P2pSecretPassword123!");

        const bridgeAddr = controller.p2pBridgeManager.getBridgeAddress("lab-p2p");
        expect(bridgeAddr).toMatch(/^127\.0\.0\.1:\d+$/);
        expect(entry!.args).toContain(bridgeAddr!);

        const child = spawnChild(entry!.command, entry!.args, {
          cwd: workspaceDir,
          env: { ...process.env, ...entry!.env },
          stdio: ["pipe", "pipe", "pipe"],
        });

        const rl = readline.createInterface({ input: child.stdout! });
        const pending = new Map<
          number,
          { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
        >();
        const textChunks: string[] = [];

        rl.on("line", (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          const msg = JSON.parse(trimmed) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
            result?: Record<string, unknown>;
            error?: { code: number; message: string };
          };
          if (msg.method === "session/update" && msg.params) {
            const u = msg.params.update as
              | { sessionUpdate?: string; content?: { type?: string; text?: string } }
              | undefined;
            if (
              u?.sessionUpdate === "agent_message_chunk" &&
              u.content?.type === "text" &&
              typeof u.content.text === "string"
            ) {
              textChunks.push(u.content.text);
            }
            return;
          }
          if (typeof msg.id === "number" && pending.has(msg.id)) {
            const w = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) {
              w.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
            } else {
              w.resolve(msg.result ?? {});
            }
          }
        });

        const rpcCall = (id: number, method: string, params: Record<string, unknown>) =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            pending.set(id, { resolve, reject });
            child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
          });

        try {
          await rpcCall(1, "initialize", {
            protocolVersion: 1,
            clientInfo: { name: "p2p-e2e-client", version: "1.0.0" },
            clientCapabilities: {},
          });
          const created = await rpcCall(2, "session/new", {
            cwd: workspaceDir,
            mcpServers: [],
          });
          const largePrompt = `P2P_HEAD_${"Z".repeat(310 * 1024)}_P2P_TAIL`;
          const prompted = await rpcCall(3, "session/prompt", {
            sessionId: String(created.sessionId),
            prompt: [{ type: "text", text: largePrompt }],
          });
          expect(prompted.stopReason).toBe("end_turn");

          const echoed = JSON.parse(textChunks.join("")) as {
            receivedLength: number;
            head: string;
            tail: string;
          };
          expect(echoed.receivedLength).toBe(largePrompt.length);
          expect(echoed.head).toBe(largePrompt.slice(0, 16));
          expect(echoed.tail).toBe(largePrompt.slice(-16));
        } finally {
          rl.close();
          child.stdin!.end();
          child.kill("SIGTERM");
          await new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
            setTimeout(resolve, 1_500);
          });
        }

        // Verify chunking strictly <= 64 KiB
        const midStats = mockRemote.stats();
        expect(midStats.totalAcquires).toBeGreaterThanOrEqual(2);
        expect(midStats.maxObservedSendBytes).toBeGreaterThan(0);
        expect(midStats.maxObservedSendBytes).toBeLessThanOrEqual(P2P_WS_CHUNK_BYTES);

        // 6. Disabling P2P card MUST close local TCP bridge and NOT re-open it via materializeAllCardClientConfigs
        await controller.rpc.toggleRemoteServer("lab-p2p", false);
        expect(controller.p2pBridgeManager.getBridgeAddress("lab-p2p")).toBeUndefined();

        // Probing a disabled P2P card temporarily opens the bridge and closes it cleanly in finally
        await controller.rpc.probeRemoteServer("lab-p2p");
        expect(controller.p2pBridgeManager.getBridgeAddress("lab-p2p")).toBeUndefined();
      } finally {
        await controller.dispose();
      }

      // 7. Verify dispose cleanly released all exact ConnectedRemote leases and closed handles
      await new Promise((r) => setTimeout(r, 50));
      const finalStats = mockRemote.stats();
      expect(finalStats.activeLeases).toBe(0);
      expect(finalStats.totalReleases).toBe(finalStats.totalAcquires);
      expect(finalStats.openHandles).toBe(0);
      expect(controller.p2pBridgeManager.getBridgeAddress("lab-p2p")).toBeUndefined();
    } finally {
      webServer?.stop(true);
      await sshServer?.close();
      dbCtx.close();
    }
  }, 30_000);
});
