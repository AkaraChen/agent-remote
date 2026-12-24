import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import {
  ACP_ADAPTER_NAMESPACE,
  ACP_ADAPTER_PACKAGE,
  PLUGIN_SETTINGS_NAMESPACE,
  createAgentRemotePlugin,
  getRemotePasswordCredentialKey,
  type AcpAdapterAgentEntry,
  type DshPluginContext,
  type DshSubagentProvider,
} from "../src/index.ts";
import { LocalServerManager } from "../src/host/local-server.ts";

const COMPILED_BIN = path.resolve(
  import.meta.dirname,
  "../../agent-remote/dist/agent-remote",
);

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Failed to allocate port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function createMockDshContext(options: {
  dshHome: string;
  acpAdapterInstalled?: boolean;
}) {
  const settingsStore = new Map<string, Record<string, unknown>>();
  const credentialsStore = new Map<string, string>();
  const subagentProviders = new Map<string, DshSubagentProvider>();
  const mountedRemotes = new Map<string, Record<string, unknown>>();

  const ctx: DshPluginContext = {
    dshHome: options.dshHome,
    settings: {
      get<T = Record<string, unknown>>(ns: string) {
        return settingsStore.get(ns) as T | undefined;
      },
      set<T = Record<string, unknown>>(ns: string, val: T) {
        settingsStore.set(ns, structuredClone(val) as Record<string, unknown>);
      },
    },
    credentials: {
      get(key: string) {
        return credentialsStore.get(key);
      },
      set(key: string, val: string) {
        credentialsStore.set(key, val);
      },
      delete(key: string) {
        credentialsStore.delete(key);
      },
    },
    subagents: {
      registerProvider(provider: DshSubagentProvider) {
        subagentProviders.set(provider.id, provider);
        return () => {
          subagentProviders.delete(provider.id);
        };
      },
      unregisterProvider(id: string) {
        subagentProviders.delete(id);
      },
    },
    remote: {
      $mount(ns: string, api: Record<string, unknown>) {
        mountedRemotes.set(ns, api);
        return () => {
          mountedRemotes.delete(ns);
        };
      },
    },
    plugins: {
      has(name: string) {
        return Boolean(options.acpAdapterInstalled && name === ACP_ADAPTER_PACKAGE);
      },
    },
  };

  return {
    ctx,
    settingsStore,
    credentialsStore,
    subagentProviders,
    mountedRemotes,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("dsh-plugin host E2E with compiled agent-remote binary", () => {
  it("starts local serve (/api/health -> 200), hot-syncs ar-local-* + subagents, and cleanly exits on dispose", async () => {
    expect(fs.existsSync(COMPILED_BIN)).toBe(true);

    const dshHome = createTempDir("dsh-local-e2e-");
    const webPort = await getFreePort();
    const sshPort = await getFreePort();

    const { ctx, settingsStore, subagentProviders } = createMockDshContext({
      dshHome,
      acpAdapterInstalled: true,
    });

    // Seed user-owned non-ar- entry that MUST be preserved
    settingsStore.set(ACP_ADAPTER_NAMESPACE, {
      defaultAgent: "user-custom-agent",
      agents: {
        "user-custom-agent": {
          name: "User Custom",
          command: "/usr/bin/custom-agent",
          args: ["--stdio"],
          env: {},
          catalogId: "custom:1",
        },
      },
    });

    const plugin = await createAgentRemotePlugin(ctx, {
      dshHome,
      initialConfig: {
        binaryPath: COMPILED_BIN,
        localServer: {
          enabled: true,
          baseIp: "127.0.0.1",
          sshPort,
          webPort,
          exposeLocalRuntime: true,
          localTools: "client",
          preferSandboxPlacement: true,
        },
      },
      autoStart: true,
    });

    let serverPid: number | null = null;
    try {
      const snap = await plugin.rpc.getState();
      expect(snap.binary.state).toBe("ready");
      expect(snap.binary.binaryPath).toBe(COMPILED_BIN);
      expect(snap.localServer.status).toBe("running");
      expect(snap.localServer.webUrl).toBe(`http://127.0.0.1:${webPort}`);
      expect(snap.localServer.sshAddress).toBe(`127.0.0.1:${sshPort}`);
      expect(snap.localServer.sshFingerprint).toMatch(/^SHA256:/);
      expect(snap.localServer.initialAdminPassword).toBeTruthy();
      serverPid = snap.localServer.pid;
      expect(serverPid).toBeGreaterThan(0);

      // Initial admin password MUST NOT be persisted to settings
      const serializedSettings = JSON.stringify(
        Object.fromEntries(settingsStore.entries()),
      );
      expect(serializedSettings).not.toContain(snap.localServer.initialAdminPassword!);

      // Verify /api/health returns 200
      const healthRes = await fetch(`${snap.localServer.webUrl}/api/health`);
      expect(healthRes.status).toBe(200);

      // Verify ar-local-* hot-sync & preservation of non-ar- entries
      const acpSettings = settingsStore.get(ACP_ADAPTER_NAMESPACE) as {
        defaultAgent?: string;
        agents?: Record<string, AcpAdapterAgentEntry & { runtime?: unknown }>;
      };
      expect(acpSettings.defaultAgent).toBe("user-custom-agent");
      expect(acpSettings.agents?.["user-custom-agent"]).toBeDefined();

      const localEntryKeys = Object.keys(acpSettings.agents ?? {}).filter((k) =>
        k.startsWith("ar-local-"),
      );
      expect(localEntryKeys.length).toBe(snap.localServer.agents.length);
      for (const key of localEntryKeys) {
        const entry = acpSettings.agents![key]!;
        expect(entry.command).toBe(COMPILED_BIN);
        expect(entry.args[0]).toBe("local");
        expect(entry.runtime).toBeUndefined();
      }

      // Verify ctx.subagents fallback provider is registered
      expect(subagentProviders.size).toBe(1);
    } finally {
      await plugin.dispose();
    }

    // Verify server process exited cleanly and subagent provider unregistered
    expect(subagentProviders.size).toBe(0);
    if (serverPid) {
      await Bun.sleep(100);
      expect(isPidAlive(serverPid)).toBe(false);
    }
  }, 30_000);

  it("manages remote server CRUD, stores password ONLY in ctx.credentials, enforces SSH TOFU & mismatch re-trust, and cleans up on delete", async () => {
    expect(fs.existsSync(COMPILED_BIN)).toBe(true);

    // Start a real remote agent-remote serve instance
    const remoteHome1 = createTempDir("dsh-remote-srv1-");
    const remoteHome2 = createTempDir("dsh-remote-srv2-");
    const pluginHome = createTempDir("dsh-plugin-home-");
    const sshPort = await getFreePort();
    const webPort1 = await getFreePort();
    const webPort2 = await getFreePort();

    const remoteServer1 = new LocalServerManager({
      dshHome: remoteHome1,
      ensureBinary: async () => COMPILED_BIN,
      config: {
        enabled: true,
        baseIp: "127.0.0.1",
        sshPort,
        webPort: webPort1,
        exposeLocalRuntime: false,
      },
    });
    let remoteServer2: LocalServerManager | null = null;

    const { ctx, settingsStore, credentialsStore } = createMockDshContext({
      dshHome: pluginHome,
      acpAdapterInstalled: false,
    });

    // Seed non-ar- user entry + extra top-level setting
    settingsStore.set(ACP_ADAPTER_NAMESPACE, {
      keepMe: true,
      agents: {
        "manual-agent": {
          name: "Manual Agent",
          command: "echo",
          args: ["hi"],
          env: {},
          catalogId: "manual",
        },
      },
    });

    const plugin = await createAgentRemotePlugin(ctx, {
      dshHome: pluginHome,
      initialConfig: {
        binaryPath: COMPILED_BIN,
        localServer: {
          enabled: false,
          baseIp: "127.0.0.1",
          sshPort: 2222,
          webPort: 3000,
          exposeLocalRuntime: false,
          localTools: "client",
          preferSandboxPlacement: true,
        },
      },
      autoStart: true,
    });

    try {
      await remoteServer1.start();
      const srv1State = remoteServer1.getState();
      const adminPassword1 = srv1State.initialAdminPassword!;
      expect(adminPassword1).toBeTruthy();

      // 1. Add remote server card with password
      const savedSnap = await plugin.rpc.saveRemoteServer({
        id: "prod-box",
        name: "Prod Box",
        enabled: true,
        host: `127.0.0.1:${sshPort}`,
        username: "admin",
        authMode: "password",
        password: adminPassword1,
        tools: "client",
        placement: "inside",
      });

      const credKey = getRemotePasswordCredentialKey("prod-box");
      expect(credKey).toBe("AGENT_REMOTE_PASSWORD_PROD_BOX");
      expect(credentialsStore.get(credKey)).toBe(adminPassword1);

      // Security iron rule: zero plaintext password in settings (both namespaces)
      const allSettingsJson = JSON.stringify(
        Object.fromEntries(settingsStore.entries()),
      );
      expect(allSettingsJson).not.toContain(adminPassword1);
      expect(savedSnap.settings.remoteServers).toHaveLength(1);

      // 2. First probe -> TOFU locks fingerprint & populates agents
      const probedSnap = await plugin.rpc.probeRemoteServer("prod-box");
      const cardAfterProbe = probedSnap.settings.remoteServers[0]!;
      expect(cardAfterProbe.fingerprint).toBe(srv1State.sshFingerprint ?? undefined);
      expect(cardAfterProbe.fingerprintMismatch).toBeNull();
      expect(cardAfterProbe.lastError).toBeNull();

      // Verify synced ar-prod-box-* entries (no `runtime`, placeholder env, fallback outside if inside unsupported)
      const acpSettings = settingsStore.get(ACP_ADAPTER_NAMESPACE) as {
        keepMe?: boolean;
        agents: Record<string, AcpAdapterAgentEntry & { runtime?: unknown }>;
      };
      expect(acpSettings.keepMe).toBe(true);
      expect(acpSettings.agents["manual-agent"]).toBeDefined();

      const remoteKeys = Object.keys(acpSettings.agents).filter((k) =>
        k.startsWith("ar-prod-box-"),
      );
      expect(remoteKeys.length).toBe(cardAfterProbe.agents.length);
      for (const agent of cardAfterProbe.agents) {
        const key = `ar-prod-box-${agent.id.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`;
        const entry = acpSettings.agents[key]!;
        expect(entry).toBeDefined();
        expect(entry.runtime).toBeUndefined();
        expect(entry.env.AGENT_REMOTE_PASSWORD).toBe(`\${${credKey}}`);
        // Fallback to outside when agent doesn't support inside
        const placementIdx = entry.args.indexOf("--placement");
        expect(placementIdx).toBeGreaterThan(-1);
        const expectedPlacement = agent.agentPlacement.includes("inside")
          ? "inside"
          : "outside";
        expect(entry.args[placementIdx + 1]).toBe(expectedPlacement);
      }

      // Still zero plaintext password anywhere in settings
      expect(
        JSON.stringify(Object.fromEntries(settingsStore.entries())),
      ).not.toContain(adminPassword1);

      // 3. Swap server on the SAME SSH port with a brand-new host key -> mismatch MUST fail closed
      await remoteServer1.stop();
      remoteServer2 = new LocalServerManager({
        dshHome: remoteHome2,
        ensureBinary: async () => COMPILED_BIN,
        config: {
          enabled: true,
          baseIp: "127.0.0.1",
          sshPort,
          webPort: webPort2,
          exposeLocalRuntime: false,
        },
      });
      await remoteServer2.start();
      const srv2State = remoteServer2.getState();
      const adminPassword2 = srv2State.initialAdminPassword!;
      expect(srv2State.sshFingerprint).not.toBe(srv1State.sshFingerprint);

      // Update stored password to server 2's password (fingerprint remains server 1's)
      await plugin.rpc.saveRemoteServer({
        id: "prod-box",
        name: "Prod Box",
        enabled: true,
        host: `127.0.0.1:${sshPort}`,
        username: "admin",
        authMode: "password",
        password: adminPassword2,
        tools: "client",
        placement: "outside",
      });

      await expect(plugin.rpc.probeRemoteServer("prod-box")).rejects.toThrow(
        /SSH host key mismatch/i,
      );

      const mismatchSnap = await plugin.rpc.getState();
      expect(mismatchSnap.settings.remoteServers[0]?.fingerprintMismatch).toEqual({
        expected: srv1State.sshFingerprint!,
        observed: srv2State.sshFingerprint!,
      });

      // 4. Explicit "Trust New Fingerprint" updates fingerprint and succeeds
      const trustedSnap = await plugin.rpc.probeRemoteServer("prod-box", {
        trustNewFingerprint: true,
      });
      expect(trustedSnap.settings.remoteServers[0]?.fingerprint).toBe(
        srv2State.sshFingerprint ?? undefined,
      );
      expect(trustedSnap.settings.remoteServers[0]?.fingerprintMismatch).toBeNull();

      // 5. Deleting card cleans up ar-prod-box-* entries AND deletes credential, preserving manual-agent
      const deletedSnap = await plugin.rpc.deleteRemoteServer("prod-box");
      expect(deletedSnap.settings.remoteServers).toHaveLength(0);
      expect(credentialsStore.has(credKey)).toBe(false);

      const acpAfterDelete = settingsStore.get(ACP_ADAPTER_NAMESPACE) as {
        keepMe?: boolean;
        agents: Record<string, unknown>;
      };
      expect(acpAfterDelete.keepMe).toBe(true);
      expect(acpAfterDelete.agents["manual-agent"]).toBeDefined();
      expect(
        Object.keys(acpAfterDelete.agents).filter((k) => k.startsWith("ar-prod-box-")),
      ).toEqual([]);

      // Also verify plugin settings persisted cleanly
      expect(settingsStore.get(PLUGIN_SETTINGS_NAMESPACE)).toBeDefined();
    } finally {
      await plugin.dispose();
      await remoteServer1.dispose();
      await remoteServer2?.dispose();
    }
  }, 45_000);
});
