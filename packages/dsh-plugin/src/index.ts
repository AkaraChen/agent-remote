import {
  AcpAdapterSynchronizer,
  buildManagedAcpEntries,
  detectAcpAdapterInstalled,
  resolveEntryEnv,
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
  resolveRemoteEffectivePlacement,
  sanitizeCardForStorage,
} from "./host/remote-servers.ts";
import {
  DEFAULT_BINARY_VERSION,
  DEFAULT_LOCAL_SERVER_CONFIG,
  DEFAULT_RELEASE_BASE_URL,
  PLUGIN_ID,
  PLUGIN_SETTINGS_NAMESPACE,
  REMOTE_RPC_NAMESPACE,
  type AgentRemoteRpcApi,
  type DshPluginContext,
  type LocalServerConfig,
  type PluginSettingsState,
  type PluginStateSnapshot,
  type RemoteServerCard,
  type RemoteServerInput,
} from "./shared/types.ts";

export * from "./shared/types.ts";
export {
  AcpAdapterSynchronizer,
  BinaryManager,
  LocalServerManager,
  RemoteServersManager,
  buildManagedAcpEntries,
  detectAcpAdapterInstalled,
  formatRemoteHostAddress,
  getCachedBinaryPath,
  getRemotePasswordCredentialKey,
  mapPlatformAssetName,
  parseFingerprintMismatch,
  parseSha256Sums,
  resolveDshHome,
  resolveEntryEnv,
  resolveRemoteEffectivePlacement,
  sanitizeCardForStorage,
};

export const DSH_PLUGIN_PACKAGE = PLUGIN_ID;
export const name = PLUGIN_ID;
export const inject = {
  optional: ["settings", "configEditor", "credentials", "subagents", "remote", "plugins"],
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

async function readPluginSettings(
  ctx: DshPluginContext,
  fallback?: Partial<PluginSettingsState>,
): Promise<PluginSettingsState> {
  const fromSettings = ctx.settings
    ? await ctx.settings.get<Partial<PluginSettingsState>>(PLUGIN_SETTINGS_NAMESPACE)
    : ctx.configEditor?.get
      ? await ctx.configEditor.get<Partial<PluginSettingsState>>(PLUGIN_SETTINGS_NAMESPACE)
      : undefined;

  const merged = {
    ...fallback,
    ...fromSettings,
  };

  return {
    ...(merged.binaryPath ? { binaryPath: merged.binaryPath } : {}),
    binaryVersion: merged.binaryVersion ?? DEFAULT_BINARY_VERSION,
    releaseBaseUrl: merged.releaseBaseUrl ?? DEFAULT_RELEASE_BASE_URL,
    localServer: {
      ...DEFAULT_LOCAL_SERVER_CONFIG,
      ...fallback?.localServer,
      ...fromSettings?.localServer,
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

  if (ctx.settings) {
    await ctx.settings.set(PLUGIN_SETTINGS_NAMESPACE, clean);
  } else if (ctx.configEditor?.set) {
    await ctx.configEditor.set(PLUGIN_SETTINGS_NAMESPACE, clean);
  }
}

export async function createAgentRemotePlugin(
  ctx: DshPluginContext,
  options: AgentRemotePluginOptions = {},
): Promise<AgentRemotePluginController> {
  const dshHome = resolveDshHome(options.dshHome ?? ctx.dshHome, options.env);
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
      clientConfigPath: remoteServersManager.getClientConfigPath(),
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

  let unmountRemote: (() => void) | undefined;
  const remoteMount =
    ctx.remote?.$mount?.bind(ctx.remote) ??
    ctx.remote?.mount?.bind(ctx.remote) ??
    ctx.remote?.provide?.bind(ctx.remote);
  if (remoteMount) {
    const maybeCleanup = remoteMount(
      REMOTE_RPC_NAMESPACE,
      rpc as unknown as Record<string, unknown>,
    );
    if (typeof maybeCleanup === "function") {
      unmountRemote = maybeCleanup;
    }
  }

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    try {
      unmountRemote?.();
    } catch {
      // Ignore
    }
    acpSync.dispose();
    await localServerManager.dispose();
  };

  if (typeof ctx.effect === "function") {
    ctx.effect(() => dispose());
  } else if (typeof ctx.on === "function") {
    ctx.on("dispose", () => {
      void dispose();
    });
  }

  const init = async (): Promise<PluginStateSnapshot> => {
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
 * Standard Cordis plugin entrypoint.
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

export default {
  name,
  inject,
  apply,
};
