import { isPortAvailableOnIp } from "../src/host/port-scanner.ts";
import { afterEach, describe, expect, it } from "bun:test";
import { spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { createHash } from "node:crypto";
import { MemberDevices } from "../src/host/member-devices.ts";
import { mockRemote } from "./stream-fixture.ts";

import { fetchRemoteAgents } from "../../agent-remote/src/client/ssh-client.ts";
import { openDatabase } from "../../agent-remote/src/db/index.ts";
import {
  startSshGatewayServer,
  type SshGatewayServer,
  type StartSshGatewayOptions,
} from "../../agent-remote/src/ssh/index.ts";
import {
  createAgentRemotePlugin,
  type CordisEntryLike,
  type DshPluginContext,
} from "../src/index.ts";
import { AgentShareStreamHost } from "../src/host/plugin-stream.ts";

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
 * Creates an executable shim script that launches `bun run agent-remote/src/cli/index.ts`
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

describe("Agent Share PluginStream (mock Remote, real SSH)", () => {
  it("authenticates, pins the host, sends >300 KiB over ACP and releases disabled bridges", async () => {
    const dshHome = createTempDir("dsh-p2p-home-");
    const dbDir = createTempDir("dsh-p2p-db-");
    const dataDir = createTempDir("dsh-p2p-data-");
    const shimDir = createTempDir("dsh-p2p-shim-");
    const workspaceDir = createTempDir("dsh-p2p-work-");
    const cliShim = process.env.TEST_AGENT_REMOTE_BIN || createAgentRemoteCliShim(shimDir);

    const dbCtx = openDatabase(path.join(dbDir, "test.db"));
    const key = crypto.randomUUID().replaceAll("-", "").repeat(2);
    let sshServer: SshGatewayServer | null = null;
    let provider: AgentShareStreamHost | undefined;

    try {
      sshServer = await startSshGatewayServer({
        db: dbCtx.db,
        deviceKey: key,
        host: "127.0.0.1",
        port: 0,
        dataDir,
        runtimes: [createEchoLargePayloadRuntime("p2p-test-agent")],
        // The synthetic runtime needs no host keys. Avoid an on-demand Cargo build during SSH auth.
        resolveHostApiKey: () => null,
      });

      // A direct loopback connection cannot assert the device principal.
      await expect(
        fetchRemoteAgents({
          host: `127.0.0.1:${sshServer.port}`,
          username: "dsh-device",
          configPath: path.join(dshHome, "direct.json"),
          acceptTofu: true,
        }),
      ).rejects.toThrow();
      const remote = mockRemote("dev-lab-gpu");
      const file = path.join(dshHome, "member-devices.json");
      const labels = new MemberDevices(file);
      remote.host.hostStatus = () => ({
        deviceId: "dev-lab-gpu",
        connectedClients: [{ deviceId: "peer", name: "Office Mac", platform: "darwin" }],
      });
      provider = new AgentShareStreamHost({ get: () => remote.host }, () => ({
        port: sshServer!.devicePort!,
        key,
      }), labels);
      const acpEntry: CordisEntryLike = {
        id: "dsh-acp-adapter",
        options: {
          id: "dsh-acp-adapter",
          name: "@zaimokuza/dsh-acp-adapter",
          config: { agents: {} },
        },
      };
      const credentialsStore = new Map<string, string>();


      let adapterInstalled = false;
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
            return adapterInstalled ? [acpEntry] : [];
          },
          async edit(entry, updater) {
            expect(entry).toBe(acpEntry);
            const current = (entry.options.config ?? {}) as Record<string, unknown>;
            entry.options.config = updater(current as never) as Record<string, unknown>;
          },
        },
        settings: {
          describe() {
            return {};
          },
        },
        get(key: string) {
          if (key === "dsHarnessRemoteClient") return remote.client;
          return (ctx as Record<string, unknown>)[key];
        },
      };

      const controller = await createAgentRemotePlugin(ctx, {
        dshHome,
        initialConfig: {
          binaryPath: cliShim,
          remoteServers: [{
            id: "lab-p2p", name: "Legacy", enabled: true, transport: "dsh-remote-p2p",
            host: "dsh-remote://dev-lab-gpu:3000", dshRemoteDeviceId: "dev-lab-gpu",
            dshRemoteWebPort: 3000, fingerprint: sshServer.hostKeyFingerprint,
            username: "alice", authMode: "password", tools: "client", placement: "outside", agents: [],
          }],
          localServer: {
            enabled: false,
            baseIp: "127.0.0.1",
            sshPort: 2222,
            webPort: 3000,
            exposeLocalRuntime: false,
            localTools: "client",
            preferSandboxPlacement: false,
          },
        },
        autoStart: true,
        sandboxCapabilitiesOverride: { canEnforceNoneNetwork: false },
      });

      try {
        // DSH 0.3 settings have no namespace get(). Sharing must still start and probe.
        const snapshot = await controller.rpc.getState();
        expect(snapshot.acpAdapterInstalled).toBe(false);
        expect(snapshot.dshRemoteClient.available).toBe(true);
        expect((await controller.rpc.listDshRemoteDevices())[0]?.id).toBe("dev-lab-gpu");
        expect(controller.p2pBridgeManager.getBridgeAddress("lab-p2p")).toBeUndefined();
        await expect(controller.rpc.probeRemoteServer("lab-p2p")).rejects.toThrow("Legacy");
        expect(remote.requests).toHaveLength(0);
        const migrated = await controller.rpc.saveRemoteServer({
          id: "lab-p2p",
          name: "Lab P2P",
          enabled: true,
          transport: "dsh-remote-p2p",
          host: "",
          dshRemoteDeviceId: "dev-lab-gpu",
          tools: "client",
          placement: "outside",
        });

        expect(migrated.settings.remoteServers[0]?.dshRemoteWebPort).toBeUndefined();
        expect(migrated.settings.remoteServers[0]?.fingerprint).toBe(sshServer.hostKeyFingerprint);
        expect(migrated.settings.remoteServers[0]?.agents.map(a => a.id)).toContain("p2p-test-agent");
        const member = {
          id: "dsh-" + createHash("sha256").update("peer").digest("hex"),
          isDevice: true, username: "DSH legacy", banned: false, disabledAgents: [], shareSecret: null,
        };
        expect(new MemberDevices(file).describe(member)).toMatchObject({
          deviceName: "Office Mac", devicePlatform: "darwin", username: "DSH legacy",
        });
        expect(labels.describe({ ...member, isDevice: false }).deviceName).toBeUndefined();
        labels.forget(member.id);
        expect(new MemberDevices(file).describe(member).deviceName).toBeUndefined();
        provider.status([member]);
        expect(labels.describe(member).deviceName).toBe("Office Mac");
        remote.host.hostStatus = () => ({ deviceId: "dev-lab-gpu" });
        const probedSnap = await controller.rpc.probeRemoteServer("lab-p2p");
        const p2pCard = probedSnap.settings.remoteServers.find((c) => c.id === "lab-p2p");
        expect(p2pCard?.authMode).toBe("device");
        expect(credentialsStore.size).toBe(0);
        const rows = dbCtx.sqlite.query("SELECT role, username FROM user").all();
        expect(rows).toEqual([{ role: "user", username: null }]);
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

        adapterInstalled = true;
        expect((await controller.syncNow()).acpAdapterInstalled).toBe(true);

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

        expect(remote.requests.length).toBeGreaterThanOrEqual(2);
        expect(remote.requests.every(id => id === "dev-lab-gpu")).toBe(true);

        // 6. Disabling P2P card MUST close local TCP bridge and NOT re-open it via materializeAllCardClientConfigs
        dbCtx.sqlite.exec("UPDATE user SET banned = 1");
        await expect(controller.rpc.probeRemoteServer("lab-p2p")).rejects.toThrow();
        dbCtx.sqlite.exec("UPDATE user SET banned = 0");
        await controller.rpc.toggleRemoteServer("lab-p2p", false);
        expect(controller.p2pBridgeManager.getBridgeAddress("lab-p2p")).toBeUndefined();

        expect(acpEntry.options.config?.agents).not.toHaveProperty("ar-lab-p2p-p2p-test-agent");
        await controller.rpc.toggleRemoteServer("lab-p2p", true);
        expect(acpEntry.options.config?.agents).toHaveProperty("ar-lab-p2p-p2p-test-agent");
        await controller.rpc.toggleRemoteServer("lab-p2p", false);

        // Probing a disabled P2P card temporarily opens the bridge and closes it cleanly in finally
        await controller.rpc.probeRemoteServer("lab-p2p");
        expect(controller.p2pBridgeManager.getBridgeAddress("lab-p2p")).toBeUndefined();
      } finally {
        await controller.dispose();
      }

      expect(remote.active.size).toBe(0);
      expect(controller.p2pBridgeManager.getBridgeAddress("lab-p2p")).toBeUndefined();
    } finally {
      provider?.dispose();
      await sshServer?.close();
      dbCtx.close();
    }
  }, 90_000);
});

it("switches SSH and Remote independently without restarting live streams", async () => {
  const home = createTempDir("dsh-independent-sharing-");
  const remote = mockRemote("local-host");
  const ctx: DshPluginContext = {
    dshHomePath: () => home,
    get: (name) => name === "dsHarnessRemote" ? remote.host : undefined,
  };
  const plugin = await createAgentRemotePlugin(ctx, {
    dshHome: home,
    initialConfig: { binaryPath: process.env.TEST_AGENT_REMOTE_BIN || createAgentRemoteCliShim(home) },
    autoStart: false,
    sandboxCapabilitiesOverride: { canEnforceNoneNetwork: false },
  });
  try {
    const { rpc } = plugin;
    const baseIp = "127.0.0.1";
    const { sshPort, webPort } = await rpc.suggestLocalPorts({ baseIp });
    const open = () => remote.client.openPluginStream(ctx, "local-host", "dsh-agent-share",
      "dsh-agent-share/sshDevice", new AbortController().signal);
    const onlyRemote = await rpc.updateLocalServer({ baseIp, sshPort, webPort, remoteEnabled: true });
    expect(onlyRemote.localServer.sshAddress).toBeNull();
    expect(await isPortAvailableOnIp(sshPort, baseIp)).toBe(true);
    const stream = await open();
    expect(new TextDecoder().decode(await stream.read() ?? undefined)).toContain("SSH-");
    const both = await rpc.updateLocalServer({ enabled: true });
    expect(both.localServer.pid).toBe(onlyRemote.localServer.pid);
    expect(await isPortAvailableOnIp(sshPort, baseIp)).toBe(false);
    await rpc.updateLocalServer({ enabled: false });
    expect(await isPortAvailableOnIp(sshPort, baseIp)).toBe(true);
    expect(stream.signal.aborted).toBe(false);
    await rpc.updateLocalServer({ enabled: true });
    await rpc.updateLocalServer({ remoteEnabled: false });
    expect(stream.signal.aborted).toBe(true);
    expect((await open()).signal.aborted).toBe(true);
    expect(await isPortAvailableOnIp(sshPort, baseIp)).toBe(false);
    expect((await rpc.updateLocalServer({ enabled: false })).localServer.status).toBe("stopped");
    expect(await isPortAvailableOnIp(sshPort, baseIp)).toBe(true);
  } finally {
    await plugin.dispose();
  }
}, 30000);
