import { afterEach, describe, expect, it } from "bun:test";
import { spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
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
 * Simulates `ds-harness-remote`'s `LoopbackHost` + `dsHarnessRemoteClient`
 * using Bun's built-in global `WebSocket` (zero `ws` package), strictly enforcing:
 * - `LOOPBACK_MAX_WS_BYTES = 256 KiB` per `ws.send`
 * - `<= 1 MiB` total queued bytes and `< 256` queued messages
 * - borrow lease acquire/release tracking
 */
function createMockDshRemoteClient(params: {
  deviceId: string;
  deviceName: string;
  allowedPorts: number[];
}) {
  let activeLeases = 0;
  let totalAcquires = 0;
  let totalReleases = 0;
  let maxObservedSendBytes = 0;

  interface OpenWsState {
    ws: WebSocket;
    queue: Uint8Array[];
    queuedBytes: number;
    closed: boolean;
    waiters: Array<() => void>;
  }

  const handles = new Map<string, OpenWsState>();
  let nextHandleNum = 1;

  const wake = (state: OpenWsState) => {
    while (state.waiters.length > 0) {
      state.waiters.shift()!();
    }
  };

  const remoteHandle: DshRemoteHandleLike = {
    deviceId: params.deviceId,
    loopback: {
      async call(method, callParams = {}, options) {
        if (method === "ws.open") {
          const port = Number(callParams.port);
          const wsPath = String(callParams.path ?? "/api/ws-ssh");
          if (!params.allowedPorts.includes(port)) {
            throw new Error(`Loopback port ${port} is not in loopback.ports`);
          }
          const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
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
            let bytes: Uint8Array;
            if (raw instanceof ArrayBuffer) {
              bytes = new Uint8Array(raw);
            } else if (ArrayBuffer.isView(raw)) {
              bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
            } else {
              bytes = Buffer.from(String(raw), "utf8");
            }
            if (bytes.byteLength > LOOPBACK_MAX_WS_BYTES) {
              state.closed = true;
              ws.close(1009, "Frame exceeds 256 KiB limit");
              wake(state);
              return;
            }
            if (
              state.queue.length >= LOOPBACK_MAX_QUEUE_MESSAGES ||
              state.queuedBytes + bytes.byteLength > LOOPBACK_MAX_QUEUE_BYTES
            ) {
              state.closed = true;
              ws.close(1009, "Queue overflow (>1MiB or >=256 msgs)");
              wake(state);
              return;
            }
            state.queue.push(bytes);
            state.queuedBytes += bytes.byteLength;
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

          const id = `ws-handle-${nextHandleNum++}`;
          handles.set(id, state);
          return { id };
        }

        if (method === "ws.send") {
          const id = String(callParams.id ?? "");
          const state = handles.get(id);
          if (!state || state.closed || state.ws.readyState !== WebSocket.OPEN) {
            throw new Error(`WebSocket handle ${id} is closed`);
          }
          const data = callParams.data as Uint8Array;
          if (!(data instanceof Uint8Array)) {
            throw new Error("ws.send expects Uint8Array data");
          }
          if (data.byteLength > LOOPBACK_MAX_WS_BYTES) {
            throw new Error(
              `ws.send exceeded LOOPBACK_MAX_WS_BYTES (${data.byteLength} > ${LOOPBACK_MAX_WS_BYTES})`,
            );
          }
          if (data.byteLength > maxObservedSendBytes) {
            maxObservedSendBytes = data.byteLength;
          }
          const copy = new Uint8Array(data.byteLength);
          copy.set(data);
          state.ws.send(copy);
          return { ok: true };
        }

        if (method === "ws.read") {
          const id = String(callParams.id ?? "");
          const state = handles.get(id);
          if (!state) {
            return { eof: true };
          }
          while (state.queue.length === 0 && !state.closed) {
            if (options?.signal?.aborted) {
              return { eof: true };
            }
            await new Promise<void>((resolve) => {
              const onAbort = () => resolve();
              options?.signal?.addEventListener("abort", onAbort, { once: true });
              state.waiters.push(() => {
                options?.signal?.removeEventListener("abort", onAbort);
                resolve();
              });
            });
          }
          if (state.queue.length > 0) {
            const chunk = state.queue.shift()!;
            state.queuedBytes -= chunk.byteLength;
            return { data: chunk, eof: false };
          }
          return { eof: true };
        }

        if (method === "ws.close") {
          const id = String(callParams.id ?? "");
          const state = handles.get(id);
          if (state) {
            handles.delete(id);
            state.closed = true;
            wake(state);
            if (
              state.ws.readyState === WebSocket.OPEN ||
              state.ws.readyState === WebSocket.CONNECTING
            ) {
              state.ws.close(1000);
            }
          }
          return { ok: true };
        }

        throw new Error(`Unknown loopback method: ${method}`);
      },
    },
  };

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
    async discoverToolWebServices(deviceId) {
      if (deviceId === params.deviceId) {
        return { ports: [...params.allowedPorts] };
      }
      return { ports: [] };
    },
    activeRemote() {
      return null;
    },
    async acquireBorrowRemote(deviceId) {
      if (deviceId !== params.deviceId) {
        throw new Error(`Unknown device ${deviceId}`);
      }
      activeLeases += 1;
      totalAcquires += 1;
      return remoteHandle;
    },
    async releaseBorrowRemote() {
      activeLeases = Math.max(0, activeLeases - 1);
      totalReleases += 1;
    },
  };

  return {
    client,
    stats: () => ({
      activeLeases,
      totalAcquires,
      totalReleases,
      maxObservedSendBytes,
      openHandles: handles.size,
    }),
  };
}

describe("dsh-plugin ds-harness-remote P2P loopback.call E2E", () => {
  it("allows local port in ds-harness-remote, lists devices, probes & spawns bare ACP entry with >300 KiB payload over P2P bridge, and cleanly releases leases on dispose", async () => {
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
      const mockRemote = createMockDshRemoteClient({
        deviceId: "dev-lab-gpu",
        deviceName: "Lab GPU Host",
        allowedPorts: [webPort],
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
      let describeCalls = 0;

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
            describeCalls += 1;
            return {};
          },
        },
        get(key: string) {
          if (key === "dsHarnessRemoteClient") return mockRemote.client;
          if (key === "dsHarnessRemote") return { active: true };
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

        // 2. allowLocalPortInDshRemote() idempotently writes loopback.ports and calls settings.describe()
        const afterAllow = await controller.rpc.allowLocalPortInDshRemote();
        expect(afterAllow.dshRemoteHost).toEqual({
          installed: true,
          loopbackPortAllowed: true,
        });
        const allowedPortsAfter = (
          dshRemoteEntry.options.config?.loopback as { ports: number[] }
        ).ports;
        expect(allowedPortsAfter).toEqual([webPort]);
        expect(describeCalls).toBeGreaterThanOrEqual(1);

        // Calling again is idempotent (no duplicate port)
        await controller.rpc.allowLocalPortInDshRemote();
        expect(
          (dshRemoteEntry.options.config?.loopback as { ports: number[] }).ports,
        ).toEqual([webPort]);

        // 3. listDshRemoteDevices() returns online device with allowedPorts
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

        // 4. Save P2P card + probe it over local bridge -> loopback.call -> real /api/ws-ssh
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
      } finally {
        await controller.dispose();
      }

      // 6. Verify dispose cleanly released all leases and closed bridge port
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
