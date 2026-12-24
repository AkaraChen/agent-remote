import {
  AcpAdapterSynchronizer,
  buildManagedAcpEntries,
  detectAcpAdapterInstalled,
  findAcpAdapterConfigEntry,
  formatAcpEntryId,
} from "./host/acp-sync.ts";
import {
  BinaryManager,
  getCachedBinaryPath,
  mapPlatformAssetName,
  parseSha256Sums,
  resolveDshHome,
} from "./host/binary-manager.ts";
import { LocalServerManager } from "./host/local-server.ts";
import {
  RemoteServersManager,
  formatRemoteHostAddress,
  getRemotePasswordCredentialKey,
  parseFingerprintMismatch,
  resolveCredentialSecret,
  resolveRemoteEffectivePlacement,
  sanitizeCardForStorage,
  unsetCredentialSecret,
} from "./host/remote-servers.ts";
import {
  DEFAULT_BINARY_VERSION,
  DEFAULT_LOCAL_SERVER_CONFIG,
  DEFAULT_RELEASE_BASE_URL,
  PLUGIN_ID,
  PLUGIN_SETTINGS_NAMESPACE,
  TYPERT_NAMESPACE,
  type AgentRemoteRpcApi,
  type CordisEntryLike,
  type DshPluginContext,
  type LocalServerConfig,
  type PluginSettingsState,
  type PluginStateSnapshot,
  type RemoteServerCard,
  type RemoteServerInput,
} from "./shared/types.ts";
import {
  PluginSettingsStateSchema,
  TYPERT,
  TYPERT_INVOCATIONS,
  TYPERT_REMOTE,
} from "./typert/contract.ts";

export * from "./shared/types.ts";
export {
  AcpAdapterSynchronizer,
  BinaryManager,
  LocalServerManager,
  PluginSettingsStateSchema,
  RemoteServersManager,
  TYPERT,
  TYPERT_INVOCATIONS,
  TYPERT_REMOTE,
  buildManagedAcpEntries,
  detectAcpAdapterInstalled,
  findAcpAdapterConfigEntry,
  formatAcpEntryId,
  formatRemoteHostAddress,
  getCachedBinaryPath,
  getRemotePasswordCredentialKey,
  mapPlatformAssetName,
  parseFingerprintMismatch,
  parseSha256Sums,
  resolveCredentialSecret,
  resolveDshHome,
  resolveRemoteEffectivePlacement,
  sanitizeCardForStorage,
  unsetCredentialSecret,
};

export const DSH_PLUGIN_PACKAGE = PLUGIN_ID;
export const name = PLUGIN_ID;
export const Config = PluginSettingsStateSchema.partial();
export const inject = {
  optional: [
    "settings",
    "configEditor",
    "credentials",
    "subagents",
    "subprocess",
    "typert",
    "loader",
    "profileContext",
  ],
};

export interface AgentRemotePluginOptions {
  dshHome?: string;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  initialConfig?: Partial<PluginSettingsState>;
  autoStart?: boolean;
}

export interface AgentRemotePluginController {
  readonly rpc: AgentRemoteRpcApi;
  readonly binaryManager: BinaryManager;
  readonly localServerManager: LocalServerManager;
  readonly remoteServersManager: RemoteServersManager;
  readonly acpSync: AcpAdapterSynchronizer;
  init(): Promise<PluginStateSnapshot>;
  syncNow(): Promise<PluginStateSnapshot>;
  dispose(): Promise<void>;
}

function findOwnConfigEntry(ctx: DshPluginContext): CordisEntryLike | undefined {
  if (ctx.fiber?.entry) {
    return ctx.fiber.entry;
  }
  const entries = ctx.configEditor?.entries?.();
  if (entries) {
    for (const entry of entries) {
      if (
        entry.options?.name === PLUGIN_ID ||
        entry.options?.id === PLUGIN_ID ||
        entry.id === PLUGIN_ID
      ) {
        return entry;
      }
    }
  }
  return undefined;
}

async function readPluginSettings(
  ctx: DshPluginContext,
  fallback?: Partial<PluginSettingsState>,
): Promise<PluginSettingsState> {
  const ownEntry = findOwnConfigEntry(ctx);
  const fromConfigEditor = ownEntry?.options?.config as
    | Partial<PluginSettingsState>
    | undefined;

  const fromSettings =
    !fromConfigEditor && ctx.settings
      ? await ctx.settings.get<Partial<PluginSettingsState>>(PLUGIN_SETTINGS_NAMESPACE)
      : undefined;

  const persisted = fromConfigEditor ?? fromSettings;
  const merged = {
    ...fallback,
    ...persisted,
  };

  return {
    ...(merged.binaryPath ? { binaryPath: merged.binaryPath } : {}),
    binaryVersion: merged.binaryVersion ?? DEFAULT_BINARY_VERSION,
    releaseBaseUrl: merged.releaseBaseUrl ?? DEFAULT_RELEASE_BASE_URL,
    localServer: {
      ...DEFAULT_LOCAL_SERVER_CONFIG,
      ...fallback?.localServer,
      ...persisted?.localServer,
    },
    remoteServers: (merged.remoteServers ?? []).map(sanitizeCardForStorage),
  };
}

async function writePluginSettings(
  ctx: DshPluginContext,
  settings: PluginSettingsState,
): Promise<void> {
  const clean: PluginSettingsState = {
    ...(settings.binaryPath ? { binaryPath: settings.binaryPath } : {}),
    ...(settings.binaryVersion ? { binaryVersion: settings.binaryVersion } : {}),
    ...(settings.releaseBaseUrl ? { releaseBaseUrl: settings.releaseBaseUrl } : {}),
    localServer: { ...settings.localServer },
    remoteServers: settings.remoteServers.map(sanitizeCardForStorage),
  };

  const ownEntry = findOwnConfigEntry(ctx);
  if (ownEntry && ctx.configEditor) {
    await ctx.configEditor.edit<Record<string, unknown>>(ownEntry, (current) => ({
      ...(current && typeof current === "object" ? current : {}),
      ...clean,
    }));
    return;
  }

  if (ctx.settings) {
    if (typeof ctx.settings.replace === "function") {
      await ctx.settings.replace(PLUGIN_SETTINGS_NAMESPACE, clean);
    } else if (typeof ctx.settings.update === "function") {
      await ctx.settings.update(PLUGIN_SETTINGS_NAMESPACE, clean);
    } else if (typeof ctx.settings.set === "function") {
      await ctx.settings.set(PLUGIN_SETTINGS_NAMESPACE, clean);
    }
  }
}

export async function createAgentRemotePlugin(
  ctx: DshPluginContext,
  options: AgentRemotePluginOptions = {},
): Promise<AgentRemotePluginController> {
  const resolvedHomeHint =
    options.dshHome ??
    ctx.dshHomePath?.() ??
    ctx.profileContext?.home ??
    ctx.dshHome;
  const dshHome = resolveDshHome(resolvedHomeHint, options.env);

  ctx.settings?.register?.(PLUGIN_SETTINGS_NAMESPACE, { auto: false });

  let settings = await readPluginSettings(ctx, options.initialConfig);

  const binaryManager = new BinaryManager({
    dshHome,
    binaryPath: settings.binaryPath,
    version: settings.binaryVersion,
    releaseBaseUrl: settings.releaseBaseUrl,
    platform: options.platform,
    arch: options.arch,
    env: options.env,
    fetchImpl: options.fetchImpl,
  });

  const localServerManager = new LocalServerManager({
    dshHome,
    ensureBinary: () => binaryManager.ensureBinary(),
    config: settings.localServer,
  });

  const acpSync = new AcpAdapterSynchronizer(ctx);

  const persistSettings = async () => {
    settings = {
      ...settings,
      localServer: localServerManager.getConfig(),
      remoteServers: remoteServersManager.listCards(),
    };
    await writePluginSettings(ctx, settings);
  };

  const syncAcp = async (): Promise<void> => {
    const entries = buildManagedAcpEntries({
      binaryPath: binaryManager.getStatus().binaryPath,
      localConfig: localServerManager.getConfig(),
      localState: localServerManager.getState(),
      localDataDir: localServerManager.getDataDir(),
      remoteCards: remoteServersManager.listCards(),
      getCardClientConfigPath: (id) =>
        remoteServersManager.getCardClientConfigPath(id),
    });
    await acpSync.sync(entries);
  };

  const remoteServersManager = new RemoteServersManager({
    dshHome,
    ensureBinary: () => binaryManager.ensureBinary(),
    credentials: ctx.credentials,
    initialCards: settings.remoteServers,
    onChange: async () => {
      await persistSettings();
      await syncAcp();
    },
  });

  const getSnapshot = (): PluginStateSnapshot => ({
    settings: {
      ...settings,
      localServer: localServerManager.getConfig(),
      remoteServers: remoteServersManager.listCards(),
    },
    binary: binaryManager.getStatus(),
    localServer: localServerManager.getState(),
    acpAdapterInstalled: detectAcpAdapterInstalled(ctx),
    syncedEntryIds: acpSync.getSyncedEntryIds(),
  });

  const rpc: AgentRemoteRpcApi = {
    async getState() {
      return getSnapshot();
    },

    async setBinaryPath(binaryPath: string) {
      const trimmed = binaryPath.trim();
      settings = {
        ...settings,
        ...(trimmed ? { binaryPath: trimmed } : { binaryPath: undefined }),
      };
      binaryManager.configure({ binaryPath: trimmed });
      await persistSettings();
      await binaryManager.ensureBinary().catch(() => {});
      await syncAcp();
      return getSnapshot();
    },

    async ensureBinary() {
      await binaryManager.ensureBinary();
      await syncAcp();
      return getSnapshot();
    },

    async updateLocalServer(patch: Partial<LocalServerConfig>) {
      await localServerManager.applyConfig(patch);
      await persistSettings();
      await syncAcp();
      return getSnapshot();
    },

    async probeLocalAgents() {
      await localServerManager.probeLocalAgents();
      await syncAcp();
      return getSnapshot();
    },

    async saveRemoteServer(input: RemoteServerInput) {
      await remoteServersManager.saveCard(input);
      return getSnapshot();
    },

    async deleteRemoteServer(id: string) {
      await remoteServersManager.deleteCard(id);
      return getSnapshot();
    },

    async toggleRemoteServer(id: string, enabled: boolean) {
      await remoteServersManager.toggleCard(id, enabled);
      return getSnapshot();
    },

    async probeRemoteServer(id: string, probeOpts?: { trustNewFingerprint?: boolean }) {
      await remoteServersManager.probeCard(id, probeOpts);
      return getSnapshot();
    },
  };

  // Expose Cordis service `agentRemote` for `@deepseek-ai/dsh-typert-loader`
  ctx.provide?.(TYPERT_NAMESPACE);
  const serviceWithTypert = Object.assign(rpc, {
    typertRemote: Object.freeze({
      service: rpc,
      serviceKey: TYPERT_NAMESPACE,
      namespace: TYPERT_NAMESPACE,
    }),
  });
  ctx.agentRemote = serviceWithTypert;

  let unregisterTypert: (() => void) | undefined;
  if (ctx.typert?.register && !ctx.typert.has?.(PLUGIN_ID)) {
    const maybeUnregister = ctx.typert.register(TYPERT);
    if (typeof maybeUnregister === "function") {
      unregisterTypert = maybeUnregister;
    }
  }

  // Re-materialize 0600 per-card client configs whenever credentials are updated
  const offCredentialsUpdated = ctx.on?.("credentials/updated", () => {
    void remoteServersManager.materializeAllCardClientConfigs().catch(() => {});
  });

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    try {
      if (typeof offCredentialsUpdated === "function") {
        offCredentialsUpdated();
      }
    } catch {
      // Ignore
    }
    try {
      unregisterTypert?.();
    } catch {
      // Ignore
    }
    if (ctx.agentRemote === serviceWithTypert) {
      delete ctx.agentRemote;
    }
    acpSync.dispose();
    await localServerManager.dispose();
  };

  // Real Cordis `ctx.effect(setup)` runs `setup()` immediately and calls the returned cleanup on dispose!
  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      void dispose();
    });
  } else if (typeof ctx.on === "function") {
    ctx.on("dispose", () => {
      void dispose();
    });
  }

  const init = async (): Promise<PluginStateSnapshot> => {
    await remoteServersManager.materializeAllCardClientConfigs().catch(() => {});

    const needsBinary =
      settings.localServer.enabled ||
      settings.localServer.exposeLocalRuntime ||
      settings.remoteServers.some((c: RemoteServerCard) => c.enabled);

    if (needsBinary) {
      try {
        await binaryManager.ensureBinary();
        if (settings.localServer.enabled) {
          await localServerManager.start();
        }
        if (settings.localServer.exposeLocalRuntime) {
          await localServerManager.probeLocalAgents().catch(() => {});
        }
      } catch (err) {
        ctx.logger?.warn?.(
          `[dsh-plugin-agent-remote] Startup binary/local init warning: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    await syncAcp();
    return getSnapshot();
  };

  if (options.autoStart) {
    await init();
  }

  return {
    rpc,
    binaryManager,
    localServerManager,
    remoteServersManager,
    acpSync,
    init,
    syncNow: async () => {
      await syncAcp();
      return getSnapshot();
    },
    dispose,
  };
}

/**
 * Standard Cordis plugin entrypoint (named exports ONLY — no `export default`
 * so Cordis Loader preserves top-level `inject` metadata).
 */
export function apply(
  ctx: DshPluginContext,
  config?: Partial<PluginSettingsState>,
): void {
  void createAgentRemotePlugin(ctx, {
    initialConfig: config,
    autoStart: true,
  });
}
