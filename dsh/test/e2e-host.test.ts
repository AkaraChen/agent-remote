import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  ACP_ADAPTER_NAMESPACE,
  ACP_ADAPTER_PACKAGE,
  ACP_AGENT_ID_PATTERN,
  PLUGIN_ID,
  TYPERT_NAMESPACE,
  buildManagedAcpEntries,
  createAgentRemotePlugin,
  getRemotePasswordCredentialKey,
  resolveAcpCatalogId,
  type AcpAdapterAgentEntry,
  type CordisEntryLike,
  type DshPluginContext,
  type SubagentProvider,
} from "../src/index.ts";
import { LocalServerManager } from "../src/host/local-server.ts";
import { PluginStateSnapshotSchema } from "../src/typert/contract.ts";

const PKG_DIR = path.resolve(import.meta.dirname, "..");
const COMPILED_BIN = path.resolve(
  import.meta.dirname,
  "../../agent-remote/dist/agent-remote",
);

beforeAll(() => {
  const requiredDistFiles = [
    path.join(PKG_DIR, "dist/index.js"),
    path.join(PKG_DIR, "dist/typert.host.js"),
    path.join(PKG_DIR, "dist/client.js"),
  ];
  if (requiredDistFiles.some((f) => !fs.existsSync(f))) {
    const proc = Bun.spawnSync(["bun", "run", "scripts/build.ts"], {
      cwd: PKG_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(
        `dsh-plugin build failed (exit ${proc.exitCode}):\n${proc.stderr.toString("utf8")}`,
      );
    }
  }
});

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

/**
 * Simulates real `@deepseek-ai/dsh@0.3.0-rc.4` + Cordis host context:
 * - `ctx.effect(setup)` IMMEDIATELY runs `setup()` and collects its returned cleanup
 * - `ctx.configEditor` (`entries()` + `edit(entry, updater)`)
 * - `ctx.credentials` (`resolve`, `set`, `unset` — NO `.get()` or `.delete()`)
 * - `ctx.subagents` (`registerProvider` with real `SubagentProvider` shape)
 * - `ctx.dshHomePath()`
 * - `ctx.on("credentials/updated", ...)`
 */
function createRealContractDshContext(options: {
  dshHome: string;
  acpAdapterInstalled?: boolean;
  initialAcpConfig?: Record<string, unknown>;
}) {
  const ownEntry: CordisEntryLike = {
    id: PLUGIN_ID,
    options: {
      id: PLUGIN_ID,
      name: PLUGIN_ID,
      config: {},
    },
  };

  const acpEntry: CordisEntryLike | null = options.acpAdapterInstalled
    ? {
        id: ACP_ADAPTER_NAMESPACE,
        options: {
          id: ACP_ADAPTER_NAMESPACE,
          name: ACP_ADAPTER_PACKAGE,
          config: structuredClone(options.initialAcpConfig ?? {}),
        },
      }
    : null;

  const entries: CordisEntryLike[] = acpEntry ? [ownEntry, acpEntry] : [ownEntry];
  const credentialsStore = new Map<string, string>();
  const subagentProviders = new Map<string, SubagentProvider>();
  const effectCleanups: Array<() => void | Promise<void>> = [];
  const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const providedServices = new Set<string>();
  const registeredTypertManifests: unknown[] = [];

  const ctx: DshPluginContext = {
    dshHomePath: () => options.dshHome,
    fiber: { entry: ownEntry },
    provide(serviceName: string) {
      providedServices.add(serviceName);
    },
    configEditor: {
      entries() {
        return entries;
      },
      edit<T = Record<string, unknown>>(
        entry: CordisEntryLike,
        updater: (current: T) => T,
      ) {
        const current = structuredClone((entry.options.config ?? {}) as T);
        entry.options.config = structuredClone(updater(current)) as Record<string, unknown>;
      },
    },
    credentials: {
      async resolve(ref: string) {
        const value = credentialsStore.get(ref);
        return value !== undefined ? { value, source: "dsh-test-vault" } : undefined;
      },
      async set(ref: string, value: string) {
        credentialsStore.set(ref, value);
      },
      async unset(ref: string) {
        credentialsStore.delete(ref);
      },
    },
    subagents: {
      registerProvider(provider: SubagentProvider) {
        subagentProviders.set(provider.name, provider);
        return () => {
          subagentProviders.delete(provider.name);
        };
      },
      unregisterProvider(providerName: string) {
        subagentProviders.delete(providerName);
      },
    },
    typert: {
      has: () => false,
      register(manifest: unknown) {
        registeredTypertManifests.push(manifest);
        return () => {
          const idx = registeredTypertManifests.indexOf(manifest);
          if (idx >= 0) registeredTypertManifests.splice(idx, 1);
        };
      },
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      let set = eventListeners.get(event);
      if (!set) {
        set = new Set();
        eventListeners.set(event, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
      };
    },
    effect(setup: () => (() => void | Promise<void>) | void) {
      // Real Cordis semantics: execute `setup()` IMMEDIATELY, save returned cleanup for unload
      const cleanup = setup();
      if (typeof cleanup === "function") {
        effectCleanups.push(cleanup);
      }
    },
  };

  const emitEvent = (event: string, ...args: unknown[]) => {
    for (const fn of eventListeners.get(event) ?? []) {
      fn(...args);
    }
  };

  const unloadViaCordisEffect = async () => {
    while (effectCleanups.length > 0) {
      const cleanup = effectCleanups.pop()!;
      await cleanup();
    }
  };

  return {
    ctx,
    ownEntry,
    acpEntry,
    credentialsStore,
    subagentProviders,
    providedServices,
    registeredTypertManifests,
    emitEvent,
    unloadViaCordisEffect,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Real DSH package & Typert manifest contracts", () => {
  it("exports no default export from dist/index.js, has valid entry-patch array cordis.patch.yml, and valid Typert host manifest", async () => {
    // 1. No `export default` and no non-function `Config` in built host bundle
    const distHost = await import(path.join(PKG_DIR, "dist/index.js"));
    expect("default" in distHost).toBe(false);
    expect("Config" in distHost).toBe(false);
    expect(distHost.name).toBe(PLUGIN_ID);
    expect(typeof distHost.apply).toBe("function");
    expect(distHost.inject).toEqual([
      "dshHomePath",
      "credentials",
      "configEditor",
      "settings",
      "subprocess",
    ]);

    // 2. cordis.patch.yml is a legal YAML entry-patch array with `- insert:`
    const patchRaw = fs.readFileSync(path.join(PKG_DIR, "cordis.patch.yml"), "utf8");
    const parsedPatch = Bun.YAML.parse(patchRaw) as Array<{
      insert?: Array<{ id?: string; name?: string; config?: Record<string, unknown> }>;
    }>;
    expect(Array.isArray(parsedPatch)).toBe(true);
    expect(parsedPatch.length).toBeGreaterThan(0);
    expect(Array.isArray(parsedPatch[0]?.insert)).toBe(true);
    expect(parsedPatch[0]!.insert![0]).toEqual({
      id: PLUGIN_ID,
      name: PLUGIN_ID,
      config: {},
    });

    // 3. dist/typert.host.js passes dsh-typert-loader manifest structure & Zod v4 codec checks
    const typertHost = await import(path.join(PKG_DIR, "dist/typert.host.js"));
    expect(typertHost.TYPERT).toBeDefined();
    expect(typertHost.TYPERT.package).toBe(PLUGIN_ID);
    expect(typertHost.TYPERT.face).toBe("host");
    expect(typertHost.TYPERT.schemas).toEqual([]);
    expect(typertHost.TYPERT.model).toEqual({
      services: [],
      events: [],
      objects: [],
    });
    expect(typertHost.TYPERT.invocations.length).toBe(21);

    for (const inv of typertHost.TYPERT.invocations) {
      if (inv.method === "updateLocalServer") {
        const patch = inv.parameters[0].codec.create();
        expect(patch.parse({ remoteEnabled: true })).toEqual({ remoteEnabled: true });
        expect(patch.parse({ remoteEnabled: false })).toEqual({ remoteEnabled: false });
      }
      expect(inv.id).toBe(`${PLUGIN_ID}#${TYPERT_NAMESPACE}/${inv.method}`);
      expect(inv.service).toBe(TYPERT_NAMESPACE);
      expect(inv.namespace).toBe(TYPERT_NAMESPACE);
      expect(inv.invocation).toEqual({ kind: "direct" });
      expect(inv.result.mode).toBe("strict");
      expect(inv.result.typeSymbol).toBe(
        `${PLUGIN_ID}#${TYPERT_NAMESPACE}/${inv.method}:result`,
      );
      expect(typeof inv.result.create).toBe("function");
      expect(typeof inv.result.create().parse).toBe("function");
      expect(typeof inv.result.jsonSchema).toBe("object");
      expect(inv.result.jsonSchema).not.toBeNull();
      expect(typeof inv.result.schema.parse).toBe("function");
      expect("_zod" in inv.result.schema).toBe(true);
      expect(Array.isArray(inv.parameters)).toBe(true);
      for (const param of inv.parameters) {
        expect(typeof param.name).toBe("string");
        expect(param.wire).toBe(param.name);
        expect(param.source).toBe("json");
        expect(param.codec.mode).toBe("strict");
        expect(param.codec.typeSymbol).toBe(
          `${PLUGIN_ID}#${TYPERT_NAMESPACE}/${inv.method}:${param.name}`,
        );
        expect(typeof param.codec.create).toBe("function");
        expect(typeof param.codec.create().parse).toBe("function");
        expect(typeof param.codec.jsonSchema).toBe("object");
        expect(param.codec.jsonSchema).not.toBeNull();
        expect(typeof param.codec.schema.parse).toBe("function");
        expect("_zod" in param.codec.schema).toBe(true);
        expect(param.strictCodec.mode).toBe("strict");
        expect(param.strictCodec.typeSymbol).toBe(param.codec.typeSymbol);
        expect(typeof param.strictCodec.create).toBe("function");
        expect(typeof param.strictCodec.create().parse).toBe("function");
        expect(typeof param.strictCodec.jsonSchema).toBe("object");
        expect(param.strictCodec.jsonSchema).not.toBeNull();
      }
    }

    const probeInv = typertHost.TYPERT.invocations.find(
      (i: { method: string }) => i.method === "probeRemoteServer",
    );
    expect(probeInv.parameters[1].acceptsUndefined).toBe(true);
    expect(probeInv.parameters[1].codec.schema.parse(undefined)).toBeUndefined();
  });
});

describe("dsh-plugin host E2E with real DSH contracts & compiled agent-remote binary", () => {
  it("mounts without ctx.effect self-destruction, serves /api/health 200, hot-syncs via configEditor.edit + real SubagentProviders, and cleanly exits on Cordis unload", async () => {
    expect(fs.existsSync(COMPILED_BIN)).toBe(true);

    const dshHome = createTempDir("dsh-local-e2e-");
    const webPort = await getFreePort();
    const sshPort = await getFreePort();

    const {
      ctx,
      ownEntry,
      acpEntry,
      subagentProviders,
      providedServices,
      registeredTypertManifests,
      unloadViaCordisEffect,
    } = createRealContractDshContext({
      dshHome,
      acpAdapterInstalled: true,
      initialAcpConfig: {
        defaultAgent: "user-custom-agent",
        agents: {
          "user-custom-agent": {
            name: "User Custom",
            command: "/usr/bin/custom-agent",
            args: ["--stdio"],
            env: {},
          },
        },
      },
    });

    const plugin = await createAgentRemotePlugin(ctx, {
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
      // Verify ctx.effect did NOT self-destruct on mount!
      expect(providedServices.has(TYPERT_NAMESPACE)).toBe(true);
      expect(ctx.agentRemote).toBeDefined();
      expect(ctx.agentRemote?.typertRemote?.serviceKey).toBe(TYPERT_NAMESPACE);
      expect(registeredTypertManifests).toHaveLength(1);

      const snap = await plugin.rpc.getState();
      const parsedSnap = PluginStateSnapshotSchema.parse(snap);
      expect(typeof parsedSnap.hostname).toBe("string");
      expect(parsedSnap.hostname!.length).toBeGreaterThan(0);
      expect(snap.acpAdapterInstalled).toBe(true);
      expect(snap.binary.state).toBe("ready");
      expect(snap.localServer.status).toBe("running");
      expect(snap.localServer.webUrl).toBe(`http://127.0.0.1:${webPort}`);
      expect(snap.localServer.sshAddress).toBe(`127.0.0.1:${sshPort}`);
      expect(snap.localServer.sshFingerprint).toMatch(/^SHA256:/);
      // Admin password is generated & passed via AGENT_REMOTE_ADMIN_PASSWORD env (never printed to stdout)
      expect(snap.localServer.initialAdminPassword).toBeNull();
      const adminPassword = await plugin.localServerManager.getAdminPassword();
      expect(adminPassword).toBeTruthy();
      serverPid = snap.localServer.pid;
      expect(serverPid).toBeGreaterThan(0);

      // Admin password MUST NOT be persisted to configEditor entries
      const serializedConfigs = JSON.stringify({
        own: ownEntry.options.config,
        acp: acpEntry!.options.config,
      });
      expect(serializedConfigs).not.toContain(adminPassword!);

      // Verify /api/health returns 200
      const healthRes = await fetch(`${snap.localServer.webUrl}/api/health`);
      expect(healthRes.status).toBe(200);

      // With exposeLocalRuntime=true, local runtimes sync to dsh-acp-adapter while preserving user config.
      const acpConfig = acpEntry!.options.config as {
        defaultAgent?: string;
        agents: Record<string, AcpAdapterAgentEntry & { runtime?: unknown; catalogId?: unknown }>;
      };
      expect(acpConfig.defaultAgent).toBe("user-custom-agent");
      expect(acpConfig.agents["user-custom-agent"]).toBeDefined();

      const localEntryKeys = Object.keys(plugin.acpSync.getEntries());
      expect(localEntryKeys.length).toBe(snap.localServer.agents.length);
      expect(Object.keys(acpConfig.agents).sort()).toEqual(["user-custom-agent", ...localEntryKeys].sort());
      for (const key of localEntryKeys) {
        expect(ACP_AGENT_ID_PATTERN.test(key)).toBe(true);
        const entry = plugin.acpSync.getEntries()[key]!;
        expect(entry.command).toBe(COMPILED_BIN);
        expect(entry.args[0]).toBe("local");
        expect("runtime" in entry).toBe(false);
        const agentIdx = entry.args.indexOf("--agent");
        const agentId = agentIdx >= 0 ? entry.args[agentIdx + 1] ?? "" : "";
        expect(entry.catalogId).toBe(resolveAcpCatalogId(agentId));
      }

      // Verify one real SubagentProvider per synced entry
      expect(subagentProviders.size).toBe(localEntryKeys.length);
      for (const key of localEntryKeys) {
        const provider = subagentProviders.get(key)!;
        expect(provider).toBeDefined();
        expect(provider.name).toBe(key);
        expect(provider.inheritsParentContext).toBe(false);
        expect(provider.capabilities).toEqual({
          outputSchema: false,
          depthLimit: false,
          toolFilter: false,
          persona: false,
        });
      }
    } finally {
      // Unload via real Cordis ctx.effect cleanup
      await unloadViaCordisEffect();
    }

    // Verify server exited cleanly, subagent providers unregistered, and ctx.agentRemote removed
    const remaining = acpEntry!.options.config as { agents: Record<string, unknown> };
    expect(Object.keys(remaining.agents)).toEqual(["user-custom-agent"]);
    expect(subagentProviders.size).toBe(0);
    expect(ctx.agentRemote).toBeUndefined();
    expect(registeredTypertManifests).toHaveLength(0);
    if (serverPid) {
      expect(isPidAlive(serverPid)).toBe(false);
    }
  }, 30_000);

  it("scans available ports via get-port-please, exempts self-held ports, rejects conflicts/unsafe ports/EADDRNOTAVAIL without killing healthy server, and migrates legacy enabled settings", async () => {
    expect(fs.existsSync(COMPILED_BIN)).toBe(true);

    const dshHome = createTempDir("dsh-port-guard-");
    const webPort = await getFreePort();
    const sshPort = await getFreePort();

    // Pre-write legacy plugin-settings.json with enabled: true and NO configured field
    const legacySettingsPath = path.join(dshHome, "agent-remote", "plugin-settings.json");
    fs.mkdirSync(path.dirname(legacySettingsPath), { recursive: true });
    fs.writeFileSync(
      legacySettingsPath,
      JSON.stringify({
        binaryPath: COMPILED_BIN,
        localServer: {
          enabled: true,
          baseIp: "127.0.0.1",
          sshPort,
          webPort,
          exposeLocalRuntime: false,
          localTools: "client",
          preferSandboxPlacement: true,
        },
        remoteServers: [],
      }),
      "utf8",
    );

    // Occupy an external TCP port to test real EADDRINUSE detection
    const occupiedServer = net.createServer();
    await new Promise<void>((resolve, reject) => {
      occupiedServer.once("error", reject);
      occupiedServer.listen(0, "127.0.0.1", () => resolve());
    });
    const occupiedAddr = occupiedServer.address();
    const occupiedPort =
      occupiedAddr && typeof occupiedAddr !== "string" ? occupiedAddr.port : 0;
    expect(occupiedPort).toBeGreaterThanOrEqual(1024);

    const { ctx, unloadViaCordisEffect } = createRealContractDshContext({
      dshHome,
      acpAdapterInstalled: false,
    });

    const plugin = await createAgentRemotePlugin(ctx, {
      autoStart: true,
    });

    try {
      const initialSnap = PluginStateSnapshotSchema.parse(await plugin.rpc.getState());
      // Backward compatibility: legacy enabled: true without configured -> configured: true
      expect(initialSnap.settings.localServer.configured).toBe(true);
      expect(initialSnap.localServer.status).toBe("running");
      const healthyPid = initialSnap.localServer.pid!;
      expect(healthyPid).toBeGreaterThan(0);

      // 1. Self-held ports are exempt from conflict when suggesting ports on compatible IP
      const selfSuggest = await plugin.rpc.suggestLocalPorts({
        baseIp: "127.0.0.1",
        preferredSshPort: sshPort,
        preferredWebPort: webPort,
      });
      expect(selfSuggest.ipBindable).toBe(true);
      expect(selfSuggest.sshPort).toBe(sshPort);
      expect(selfSuggest.webPort).toBe(webPort);
      expect(selfSuggest.sshPortChanged).toBe(false);
      expect(selfSuggest.webPortChanged).toBe(false);

      // 2. Externally occupied port + browser-unsafe web port (6000) auto-shift cleanly
      const shiftedSuggest = await plugin.rpc.suggestLocalPorts({
        baseIp: "127.0.0.1",
        preferredSshPort: occupiedPort,
        preferredWebPort: 6000,
      });
      expect(shiftedSuggest.ipBindable).toBe(true);
      expect(shiftedSuggest.sshPort).not.toBe(occupiedPort);
      expect(shiftedSuggest.sshPortChanged).toBe(true);
      expect(shiftedSuggest.webPort).not.toBe(6000);
      expect(shiftedSuggest.webPort).not.toBe(shiftedSuggest.sshPort);
      expect(shiftedSuggest.webPortChanged).toBe(true);

      // 3. Unbindable IP returns ipBindable: false
      const unbindableSuggest = await plugin.rpc.suggestLocalPorts({
        baseIp: "198.51.100.99",
        preferredSshPort: 2222,
        preferredWebPort: 3000,
      });
      expect(unbindableSuggest.ipBindable).toBe(false);
      expect(unbindableSuggest.error).toContain("EADDRNOTAVAIL");

      // 4. Backend applyConfig guardrails reject invalid/conflicting configs WITHOUT killing healthy server!
      await expect(
        plugin.rpc.updateLocalServer({ sshPort: 2222, webPort: 2222 }),
      ).rejects.toThrow(/不能相同/);
      await expect(
        plugin.rpc.updateLocalServer({ sshPort: 80 }),
      ).rejects.toThrow(/1024–65535/);
      await expect(
        plugin.rpc.updateLocalServer({ webPort: 6000 }),
      ).rejects.toThrow(/ERR_UNSAFE_PORT/);
      await expect(
        plugin.rpc.updateLocalServer({ baseIp: "198.51.100.99" }),
      ).rejects.toThrow(/EADDRNOTAVAIL/);
      await expect(
        plugin.rpc.updateLocalServer({ sshPort: occupiedPort }),
      ).rejects.toThrow(/EADDRINUSE/);

      // Healthy server process MUST still be alive with the exact same PID & config
      const afterRejected = await plugin.rpc.getState();
      expect(afterRejected.localServer.status).toBe("running");
      expect(afterRejected.localServer.pid).toBe(healthyPid);
      expect(isPidAlive(healthyPid)).toBe(true);
      expect(afterRejected.settings.localServer.sshPort).toBe(sshPort);
      expect(afterRejected.settings.localServer.webPort).toBe(webPort);
    } finally {
      await unloadViaCordisEffect();
      await new Promise<void>((resolve) => occupiedServer.close(() => resolve()));
    }
  }, 30_000);

  it("manages remote server CRUD with real ctx.credentials (resolve/set/unset), per-card 0600 client config, SSH TOFU/mismatch/re-trust, and clean deletion", async () => {
    expect(fs.existsSync(COMPILED_BIN)).toBe(true);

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

    const {
      ctx,
      ownEntry,
      acpEntry,
      credentialsStore,
      emitEvent,
      unloadViaCordisEffect,
    } = createRealContractDshContext({
      dshHome: pluginHome,
      acpAdapterInstalled: true,
      initialAcpConfig: {
        keepMe: true,
        agents: {
          "manual-agent": {
            name: "Manual Agent",
            command: "echo",
            args: ["hi"],
            env: {},
          },
        },
      },
    });

    const plugin = await createAgentRemotePlugin(ctx, {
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
      // With enabled: false & exposeLocalRuntime: false, init() still auto-probes local agents
      // via `agents --json` when binary is ready (excluding `dsh`) and populates sandboxCapabilities.
      const initSnap = PluginStateSnapshotSchema.parse(await plugin.rpc.getState());
      expect(initSnap.hostname).toBeTruthy();
      expect(initSnap.localServer.agents.some((a) => a.id === "dsh")).toBe(false);
      expect(plugin.localServerManager.hasProbedSandboxCapabilities()).toBe(true);

      const sandboxState = await plugin.rpc.getSessionSandbox("s1");
      expect(sandboxState.canEnforceNoneNetwork).toBe(true);
      expect(sandboxState.backend).toBe(
        process.platform === "darwin" ? "seatbelt" : "bubblewrap",
      );

      await remoteServer1.start();
      const srv1State = remoteServer1.getState();
      const adminPassword1 = (await remoteServer1.getAdminPassword())!;
      expect(adminPassword1).toBeTruthy();

      // 1. Save disabled, then enable without a separate probe.
      const savedSnap = await plugin.rpc.saveRemoteServer({
        id: "prod-box",
        name: "Prod Box",
        enabled: false,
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

      // Per-card 0600 runtime config file exists with strict permissions
      const perCardPath = plugin.remoteServersManager.getCardClientConfigPath("prod-box");
      expect(fs.existsSync(perCardPath)).toBe(true);
      if (process.platform !== "win32") {
        expect(fs.statSync(perCardPath).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(perCardPath)).mode & 0o777).toBe(0o700);
      }

      // Security iron rule: zero plaintext password in ownEntry, acpEntry, & plugin-settings.json
      const pluginSettingsPath = plugin.settingsFilePath;
      expect(fs.existsSync(pluginSettingsPath)).toBe(true);
      if (process.platform !== "win32") {
        expect(fs.statSync(pluginSettingsPath).mode & 0o777).toBe(0o600);
      }
      // Own Cordis entry must NOT be edited (prevents HMR self-restart)
      expect(ownEntry.options.config).toEqual({});

      const pluginSettingsRaw = fs.readFileSync(pluginSettingsPath, "utf8");
      const allConfigsJson = JSON.stringify({
        own: ownEntry.options.config,
        acp: acpEntry!.options.config,
        pluginSettingsFile: pluginSettingsRaw,
      });
      expect(allConfigsJson).not.toContain(adminPassword1);
      expect(savedSnap.settings.remoteServers).toHaveLength(1);

      // Verify a second plugin instance pointing to the same dshHome restores saved settings cleanly
      const reloaded = await createAgentRemotePlugin(ctx, { autoStart: false });
      try {
        const reloadedSnap = await reloaded.rpc.getState();
        expect(reloadedSnap.settings.remoteServers).toHaveLength(1);
        expect(reloadedSnap.settings.remoteServers[0]?.id).toBe("prod-box");
        expect(reloadedSnap.settings.localServer.enabled).toBe(false);
        expect(reloadedSnap.settings.localServer.exposeLocalRuntime).toBe(false);
      } finally {
        await reloaded.dispose();
      }

      // Enabling a never-probed host performs TOFU and discovers agents.
      const probedSnap = await plugin.rpc.toggleRemoteServer("prod-box", true);
      const cardAfterProbe = probedSnap.settings.remoteServers[0]!;
      expect(cardAfterProbe.fingerprint).toBe(srv1State.sshFingerprint ?? undefined);
      expect(cardAfterProbe.fingerprintMismatch).toBeNull();
      expect(cardAfterProbe.lastError).toBeNull();

      // Verify synced ar-prod-box-* entries: ONLY AGENT_REMOTE_CONFIG in env, zero `${...}` placeholders, zero `runtime`, zero `catalogId`
      const acpConfig = acpEntry!.options.config as {
        keepMe?: boolean;
        agents: Record<string, AcpAdapterAgentEntry & { runtime?: unknown; catalogId?: unknown }>;
      };
      expect(acpConfig.keepMe).toBe(true);
      expect(acpConfig.agents["manual-agent"]).toBeDefined();

      const remoteKeys = Object.keys(acpConfig.agents).filter((k) =>
        k.startsWith("ar-prod-box-"),
      );
      expect(remoteKeys.length).toBe(cardAfterProbe.agents.length);
      for (const agent of cardAfterProbe.agents) {
        const key = `ar-prod-box-${agent.id.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`;
        expect(ACP_AGENT_ID_PATTERN.test(key)).toBe(true);
        const entry = acpConfig.agents[key]!;
        expect(entry).toBeDefined();
        expect(entry.runtime).toBeUndefined();
        expect(entry.catalogId).toBe(resolveAcpCatalogId(agent.id));
        expect(entry.env).toEqual({ AGENT_REMOTE_CONFIG: perCardPath });
        const placementIdx = entry.args.indexOf("--placement");
        expect(placementIdx).toBeGreaterThan(-1);
        const expectedPlacement = agent.agentPlacement.includes("inside")
          ? "inside"
          : "outside";
        expect(entry.args[placementIdx + 1]).toBe(expectedPlacement);
      }

      // 3. Test credentials/updated event re-materializes 0600 file
      credentialsStore.set(credKey, "rotated-temp-pw");
      emitEvent("credentials/updated", { key: credKey });
      await Bun.sleep(50);
      expect(fs.readFileSync(perCardPath, "utf8")).toContain("rotated-temp-pw");

      // 4. Swap server on SAME SSH port with new host key -> mismatch MUST fail closed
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
      const adminPassword2 = (await remoteServer2.getAdminPassword())!;
      expect(srv2State.sshFingerprint).not.toBe(srv1State.sshFingerprint);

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

      // 5. Explicit "Trust New Fingerprint" updates fingerprint & 0600 client file
      const trustedSnap = await plugin.rpc.probeRemoteServer("prod-box", {
        trustNewFingerprint: true,
      });
      expect(trustedSnap.settings.remoteServers[0]?.fingerprint).toBe(
        srv2State.sshFingerprint ?? undefined,
      );
      expect(trustedSnap.settings.remoteServers[0]?.fingerprintMismatch).toBeNull();
      expect(fs.readFileSync(perCardPath, "utf8")).toContain(srv2State.sshFingerprint!);

      // 6. Deleting card unsets credential, deletes 0600 file, and cleans up ar-prod-box-* entries
      const deletedSnap = await plugin.rpc.deleteRemoteServer("prod-box");
      expect(deletedSnap.settings.remoteServers).toHaveLength(0);
      expect(credentialsStore.has(credKey)).toBe(false);
      expect(fs.existsSync(perCardPath)).toBe(false);

      const acpAfterDelete = acpEntry!.options.config as {
        keepMe?: boolean;
        agents: Record<string, unknown>;
      };
      expect(acpAfterDelete.keepMe).toBe(true);
      expect(acpAfterDelete.agents["manual-agent"]).toBeDefined();
      expect(
        Object.keys(acpAfterDelete.agents).filter((k) => k.startsWith("ar-prod-box-")),
      ).toEqual([]);
    } finally {
      await unloadViaCordisEffect();
      await remoteServer1.dispose();
      await remoteServer2?.dispose();
    }
  }, 45_000);

  it("maps OAR agentIds to dsh-acp-adapter catalogId icons while omitting runtime on all synced entries", async () => {
    const expectedMappings: ReadonlyArray<[string, string]> = [
      ["antigravity", "antigravity-acp"],
      ["claude", "claude-acp"],
      ["codex", "codex-acp"],
      ["grok", "grok-build"],
      ["pi", "pi-acp"],
      ["opencode", "opencode"],
      ["gemini", "gemini"],
      ["cursor", "cursor"],
      ["devin", "devin"],
      ["qwen", "qwen-code"],
      ["qoder", "qoder"],
      ["muse", "muse-code"],
      ["codebuddy", "codebuddy-code"],
      ["factory", "factory-droid"],
      ["amp", "amp-acp"],
      ["kimi", "kimi-code"],
    ];

    for (const [agentId, expectedCatalogId] of expectedMappings) {
      expect(resolveAcpCatalogId(agentId)).toBe(expectedCatalogId);
    }
    expect(resolveAcpCatalogId("unknown-custom-agent")).toBeUndefined();

    const dshHome = createTempDir("dsh-catalog-id-");
    const { ctx, acpEntry } = createRealContractDshContext({
      dshHome,
      acpAdapterInstalled: true,
    });
    const plugin = await createAgentRemotePlugin(ctx, {
      initialConfig: { binaryPath: COMPILED_BIN },
      autoStart: false,
    });

    try {
      const entries = buildManagedAcpEntries({
        binaryPath: COMPILED_BIN,
        localConfig: {
          enabled: false,
          baseIp: "127.0.0.1",
          sshPort: 2222,
          webPort: 3000,
          exposeLocalRuntime: true,
          localTools: "client",
          preferSandboxPlacement: false,
        },
        localState: {
          status: "stopped",
          pid: null,
          webUrl: null,
          sshAddress: null,
          sshFingerprint: null,
          initialAdminPassword: null,
          error: null,
          sandboxAvailable: false,
          agents: [
            {
              id: "claude",
              name: "Claude Code",
              installed: true,
              via: "executable",
              version: "2.0.0",
              agentPlacement: ["outside"],
            },
            {
              id: "antigravity",
              name: "Antigravity",
              installed: true,
              via: "executable",
              version: "1.0.0",
              agentPlacement: ["outside"],
            },
            {
              id: "custom-agent",
              name: "Custom Agent",
              installed: true,
              via: "executable",
              version: "1.0.0",
              agentPlacement: ["outside"],
            },
          ],
        },
        localDataDir: plugin.localServerManager.getDataDir(),
        remoteCards: [
          {
            id: "srv1",
            name: "Server 1",
            enabled: true,
            host: "127.0.0.1",
            port: 2222,
            username: "admin",
            authMode: "password",
            tools: "client",
            placement: "outside",
            agents: [
              {
                id: "grok",
                name: "Grok",
                installed: true,
                via: "executable",
                version: "1.0.0",
                agentPlacement: ["outside"],
              },
              {
                id: "codex",
                name: "Codex",
                installed: true,
                via: "executable",
                version: "1.0.0",
                agentPlacement: ["outside"],
              },
              {
                id: "pi",
                name: "Pi",
                installed: true,
                via: "executable",
                version: "1.0.0",
                agentPlacement: ["outside"],
              },
            ],
          },
        ],
        getCardClientConfigPath: (id) =>
          plugin.remoteServersManager.getCardClientConfigPath(id),
      });

      await plugin.acpSync.sync(entries);

      const syncedAgents = (
        acpEntry!.options.config as {
          agents: Record<string, AcpAdapterAgentEntry & { runtime?: unknown }>;
        }
      ).agents;

      expect(syncedAgents["ar-local-claude"]?.catalogId).toBe("claude-acp");
      expect(syncedAgents["ar-srv1-grok"]?.catalogId).toBe("grok-build");
      expect(syncedAgents["ar-srv1-codex"]?.catalogId).toBe("codex-acp");
      expect(syncedAgents["ar-srv1-pi"]?.catalogId).toBe("pi-acp");

      // Critical: `runtime` must NEVER be set on synced dsh-acp-adapter entries
      for (const entry of Object.values(syncedAgents)) {
        expect("runtime" in entry).toBe(false);
        expect(entry.runtime).toBeUndefined();
      }
    } finally {
      await plugin.dispose();
    }
  });

  it("auto-probes local agents (excluding dsh) when Share This Device is enabled even with exposeLocalRuntime=false", async () => {
    expect(fs.existsSync(COMPILED_BIN)).toBe(true);

    const dshHome = createTempDir("dsh-local-auto-probe-");
    const webPort = await getFreePort();
    const sshPort = await getFreePort();

    const { ctx } = createRealContractDshContext({
      dshHome,
      acpAdapterInstalled: true,
    });

    const plugin = await createAgentRemotePlugin(ctx, {
      initialConfig: {
        binaryPath: COMPILED_BIN,
        localServer: {
          enabled: false,
          baseIp: "127.0.0.1",
          sshPort,
          webPort,
          exposeLocalRuntime: false,
          localTools: "client",
          preferSandboxPlacement: true,
        },
      },
      autoStart: true,
    });

    let probeCount = 0;
    const origProbe = plugin.localServerManager.probeLocalAgents.bind(
      plugin.localServerManager,
    );
    plugin.localServerManager.probeLocalAgents = async () => {
      probeCount += 1;
      return await origProbe();
    };

    try {
      const snap = await plugin.rpc.updateLocalServer({ enabled: true });
      expect(snap.localServer.status).toBe("running");
      expect(snap.settings.localServer.exposeLocalRuntime).toBe(false);
      expect(probeCount).toBe(1);
      expect(snap.localServer.agents.some((a) => a.id === "dsh")).toBe(false);
    } finally {
      await plugin.dispose();
    }

    // Also verify init() auto-probes when enabled=true and exposeLocalRuntime=false
    const webPort2 = await getFreePort();
    const sshPort2 = await getFreePort();
    const { ctx: ctx2 } = createRealContractDshContext({
      dshHome: createTempDir("dsh-local-init-probe-"),
      acpAdapterInstalled: true,
    });
    const plugin2 = await createAgentRemotePlugin(ctx2, {
      initialConfig: {
        binaryPath: COMPILED_BIN,
        localServer: {
          enabled: true,
          baseIp: "127.0.0.1",
          sshPort: sshPort2,
          webPort: webPort2,
          exposeLocalRuntime: false,
          localTools: "client",
          preferSandboxPlacement: true,
        },
      },
      autoStart: false,
    });
    let initProbeCount = 0;
    const origInitProbe = plugin2.localServerManager.probeLocalAgents.bind(
      plugin2.localServerManager,
    );
    plugin2.localServerManager.probeLocalAgents = async () => {
      initProbeCount += 1;
      return await origInitProbe();
    };
    try {
      const snap2 = await plugin2.init();
      expect(snap2.localServer.status).toBe("running");
      expect(initProbeCount).toBe(1);
      expect(snap2.localServer.agents.some((a) => a.id === "dsh")).toBe(false);
    } finally {
      await plugin2.dispose();
    }
  }, 30_000);

  it("locale/*.json omits redundant meta.detail, removes docs/DETAIL*.md, and keeps docs/SKILL.md", () => {
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(PKG_DIR, "package.json"), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
      files?: string[];
      dsh?: { client?: { immediately?: boolean } };
    };
    expect(pkgJson.dependencies).toBeUndefined();
    expect(pkgJson.files).toContain("docs");
    expect(pkgJson.dsh?.client?.immediately).toBeUndefined();

    for (const localeRel of ["locale/zh.json", "locale/en.json"]) {
      const localeJson = JSON.parse(
        fs.readFileSync(path.join(PKG_DIR, localeRel), "utf8"),
      ) as { meta?: { description?: string; detail?: string } };
      expect(localeJson.meta?.description?.trim().length).toBeGreaterThan(0);
      expect(localeJson.meta?.detail).toBeUndefined();
    }

    expect(fs.existsSync(path.join(PKG_DIR, "docs/DETAIL.md"))).toBe(false);
    expect(fs.existsSync(path.join(PKG_DIR, "docs/DETAIL.zh.md"))).toBe(false);

    const skillPath = path.join(PKG_DIR, "docs/SKILL.md");
    expect(fs.existsSync(skillPath)).toBe(true);
    expect(fs.readFileSync(skillPath, "utf8").trim().length).toBeGreaterThan(0);
  });

  it("auto-prefers inside placement for remote agents supporting inside and always passes --tools client for DSH workspaces", async () => {
    const { buildManagedAcpEntries, resolveRemoteEffectivePlacement } = await import(
      "../src/index.ts"
    );

    expect(
      resolveRemoteEffectivePlacement(
        { placement: "outside" },
        { agentPlacement: ["outside", "inside"] },
      ),
    ).toBe("inside");
    expect(
      resolveRemoteEffectivePlacement(
        { placement: "inside" },
        { agentPlacement: ["outside"] },
      ),
    ).toBe("outside");

    const entries = buildManagedAcpEntries({
      binaryPath: "/usr/local/bin/agent-remote",
      localConfig: {
        enabled: false,
        baseIp: "127.0.0.1",
        sshPort: 2222,
        webPort: 3000,
        exposeLocalRuntime: false,
        localTools: "client",
        preferSandboxPlacement: true,
      },
      localState: {
        status: "stopped",
        pid: null,
        webUrl: null,
        sshAddress: null,
        sshFingerprint: null,
        initialAdminPassword: null,
        error: null,
        agents: [],
        sandboxAvailable: true,
      },
      localDataDir: "/tmp/ar-local",
      remoteCards: [
        {
          id: "gpu-box",
          name: "GPU Box",
          enabled: true,
          host: "gpu.internal:2222",
          username: "dev",
          authMode: "password",
          tools: "sandbox",
          placement: "outside",
          agents: [
            {
              id: "claude",
              name: "Claude",
              via: "executable",
              version: "1.0.0",
              agentPlacement: ["outside", "inside"],
            },
            {
              id: "codex",
              name: "Codex",
              via: "executable",
              version: "1.0.0",
              agentPlacement: ["outside"],
            },
          ],
        },
      ],
      getCardClientConfigPath: (id) => `/tmp/clients/${id}.json`,
    });

    expect(entries["ar-gpu-box-claude"]?.args).toEqual([
      "connect",
      "--host",
      "gpu.internal:2222",
      "--user",
      "dev",
      "--agent",
      "claude",
      "--tools",
      "client",
      "--placement",
      "inside",
    ]);
    expect(entries["ar-gpu-box-codex"]?.args).toEqual([
      "connect",
      "--host",
      "gpu.internal:2222",
      "--user",
      "dev",
      "--agent",
      "codex",
      "--tools",
      "client",
      "--placement",
      "outside",
    ]);
  });
});
