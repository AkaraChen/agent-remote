import { MemberDevices } from "./host/member-devices.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AcpAdapterSynchronizer,
  ACP_CATALOG_ID_BY_AGENT_ID,
  buildManagedAcpEntries,
  detectAcpAdapterInstalled,
  findAcpAdapterConfigEntry,
  formatAcpEntryId,
  resolveAcpCatalogId,
} from "./host/acp-sync.ts";
import {
  NPMMIRROR_REGISTRY_ACP_URL,
  NPM_REGISTRY_ACP_URL,
  clearAcpAdapterVersionCache,
  compareSemver,
  detectDshRuntimeVersion,
  parseSemver,
  resolveRecommendedAcpAdapterSpec,
  satisfiesSemverRange,
  selectMatchingAcpAdapterVersion,
} from "./host/acp-version.ts";
import {
  BinaryManager,
  getCachedBinaryPath,
  mapPlatformAssetName,
  parseSha256Sums,
  resolveDshHome,
} from "./host/binary-manager.ts";
import {
  LocalMembersManager,
  generateShareSecret,
  getSharedMemberSecretCredentialKey,
  validateSharedMemberUsername,
} from "./host/local-members.ts";
import {
  LOCAL_ADMIN_PASSWORD_CREDENTIAL_KEY,
  LocalServerManager,
} from "./host/local-server.ts";
import {
  detectNetworkInterfaces,
  isPrivateLanIp,
  isTailscaleIp,
  isVirtualContainerInterface,
  parseTailscaleStatusJson,
} from "./host/network-interfaces.ts";
import {
  probeIpBindable,
  suggestLocalPorts,
  validateLocalServerConfig,
} from "./host/port-scanner.ts";
import {
  DshRemoteP2pBridgeManager,
  AgentShareStreamHost,
  createAgentShareInvite,
  acceptAgentShareInvite,
  getDshRemoteClientStatus,
  listDshRemoteDevices,
  STREAM_UPGRADE,
} from "./host/plugin-stream.ts";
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
  HOST_UNSANDBOXED_TOOLS,
  SANDBOX_TOOL_NAMES,
  SessionSandboxController,
  getSessionSandboxesFilePath,
  spawnNdjsonSandboxWorker,
  type SandboxWorkerFactory,
  type SandboxWorkerHandle,
} from "./host/session-sandbox.ts";
import {
  AGENT_REMOTE_MANAGE_TOOL_NAME,
  AGENT_REMOTE_SKILL_NAME,
  AGENT_REMOTE_SKILL_RANK,
  createAgentRemoteManageTool,
  loadBuiltinSkillMarkdown,
  registerAgentRemoteSkillAndTool,
} from "./host/skill.ts";
import {
  buildDirectShareUri,
  buildP2pShareUri,
  isAgentRemoteShareUri,
  parseAgentRemoteShareUri,
  type ParsedShareUri,
} from "./shared/share-uri.ts";
import {
  ACP_ADAPTER_PACKAGE,
  DEFAULT_BINARY_VERSION,
  DEFAULT_LOCAL_SERVER_CONFIG,
  DEFAULT_RELEASE_BASE_URL,
  PLUGIN_ID,
  TYPERT_NAMESPACE,
  readCtxService,
  type AgentRemoteRpcApi,
  type CreateSharedMemberInput,
  type DshCredentialsService,
  type DshPluginContext,
  type DshPluginManagerService,
  type DshTypertService,
  sharingEnabled,
  type LocalServerConfig,
  type NetworkInterfaceOption,
  type PluginSettingsState,
  type PluginStateSnapshot,
  type RemoteServerCard,
  type RemoteServerInput,
  type SandboxCapabilitiesSummary,
  type SuggestLocalPortsInput,
  type SuggestedLocalPorts,
  type UpdateSessionSandboxInput,
  type UpdateSharedMemberInput,
} from "./shared/types.ts";
import {
  PluginSettingsStateSchema,
  TYPERT,
  TYPERT_INVOCATIONS,
  TYPERT_REMOTE,
} from "./typert/contract.ts";

export * from "./shared/types.ts";
export {
  ACP_CATALOG_ID_BY_AGENT_ID,
  AGENT_REMOTE_MANAGE_TOOL_NAME,
  AGENT_REMOTE_SKILL_NAME,
  AGENT_REMOTE_SKILL_RANK,
  AcpAdapterSynchronizer,
  BinaryManager,
  DshRemoteP2pBridgeManager,
  HOST_UNSANDBOXED_TOOLS,
  LOCAL_ADMIN_PASSWORD_CREDENTIAL_KEY,
  LocalMembersManager,
  LocalServerManager,
  NPMMIRROR_REGISTRY_ACP_URL,
  NPM_REGISTRY_ACP_URL,
  PluginSettingsStateSchema,
  RemoteServersManager,
  SANDBOX_TOOL_NAMES,
  SessionSandboxController,
  TYPERT,
  TYPERT_INVOCATIONS,
  TYPERT_REMOTE,
  buildDirectShareUri,
  buildManagedAcpEntries,
  buildP2pShareUri,
  clearAcpAdapterVersionCache,
  compareSemver,
  createAgentRemoteManageTool,
  detectAcpAdapterInstalled,
  detectDshRuntimeVersion,
  detectNetworkInterfaces,
  findAcpAdapterConfigEntry,
  formatAcpEntryId,
  formatRemoteHostAddress,
  generateShareSecret,
  getCachedBinaryPath,
  AgentShareStreamHost,
  getDshRemoteClientStatus,
  getRemotePasswordCredentialKey,
  getSessionSandboxesFilePath,
  getSharedMemberSecretCredentialKey,
  isAgentRemoteShareUri,
  isPrivateLanIp,
  isTailscaleIp,
  isVirtualContainerInterface,
  listDshRemoteDevices,
  loadBuiltinSkillMarkdown,
  mapPlatformAssetName,
  parseAgentRemoteShareUri,
  parseFingerprintMismatch,
  parseSemver,
  parseSha256Sums,
  parseTailscaleStatusJson,
  probeIpBindable,
  registerAgentRemoteSkillAndTool,
  resolveAcpCatalogId,
  resolveCredentialSecret,
  resolveDshHome,
  resolveRecommendedAcpAdapterSpec,
  resolveRemoteEffectivePlacement,
  sanitizeCardForStorage,
  satisfiesSemverRange,
  selectMatchingAcpAdapterVersion,
  spawnNdjsonSandboxWorker,
  suggestLocalPorts,
  unsetCredentialSecret,
  validateLocalServerConfig,
  validateSharedMemberUsername,
  type ParsedShareUri,
  type SandboxWorkerFactory,
  type SandboxWorkerHandle,
};

export const DSH_PLUGIN_PACKAGE = PLUGIN_ID;
export const name = PLUGIN_ID;
export const inject = [
  "dshHomePath",
  "credentials",
  "configEditor",
  "settings",
  "subprocess",
];

export interface AgentRemotePluginOptions {
  dshHome?: string;
  fetchImpl?: typeof fetch;
  acpRegistryFetchImpl?: typeof fetch;
  dshRuntimeVersion?: string | null;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  initialConfig?: Partial<PluginSettingsState>;
  autoStart?: boolean;
  sandboxWorkerFactory?: SandboxWorkerFactory;
  sandboxCapabilitiesOverride?: SandboxCapabilitiesSummary;
  detectNetworkInterfacesFn?: () => Promise<NetworkInterfaceOption[]>;
}

export interface AgentRemotePluginController {
  readonly rpc: AgentRemoteRpcApi;
  readonly binaryManager: BinaryManager;
  readonly localServerManager: LocalServerManager;
  readonly localMembersManager: LocalMembersManager;
  readonly remoteServersManager: RemoteServersManager;
  readonly p2pBridgeManager: DshRemoteP2pBridgeManager;
  readonly acpSync: AcpAdapterSynchronizer;
  readonly sessionSandbox: SessionSandboxController;
  readonly settingsFilePath: string;
  init(): Promise<PluginStateSnapshot>;
  syncNow(): Promise<PluginStateSnapshot>;
  dispose(): Promise<void>;
}

export function getPluginSettingsFilePath(dshHome: string): string {
  return path.join(dshHome, "agent-remote", "plugin-settings.json");
}

function readPluginSettingsFile(
  settingsFilePath: string,
  fallback?: Partial<PluginSettingsState>,
): PluginSettingsState {
  let fromDisk: Partial<PluginSettingsState> | undefined;
  try {
    if (fs.existsSync(settingsFilePath)) {
      const raw = fs.readFileSync(settingsFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PluginSettingsState>;
      if (parsed && typeof parsed === "object") {
        fromDisk = parsed;
      }
    }
  } catch {
    // Corrupted or unreadable file falls back to defaults/initialConfig
  }

  const merged = {
    ...fallback,
    ...fromDisk,
  };

  const localServer: LocalServerConfig = {
    ...DEFAULT_LOCAL_SERVER_CONFIG,
    ...fallback?.localServer,
    ...fromDisk?.localServer,
  };
  if (
    fromDisk?.localServer?.enabled === true &&
    fromDisk?.localServer?.configured === undefined
  ) {
    localServer.configured = true;
  }

  return {
    ...(merged.binaryPath ? { binaryPath: merged.binaryPath } : {}),
    binaryVersion: merged.binaryVersion ?? DEFAULT_BINARY_VERSION,
    releaseBaseUrl: merged.releaseBaseUrl ?? DEFAULT_RELEASE_BASE_URL,
    sandboxFeatureEnabled: merged.sandboxFeatureEnabled ?? false,
    localServer,
    remoteServers: (merged.remoteServers ?? []).map(sanitizeCardForStorage),
  };
}

/**
 * Atomically persists own plugin settings to `$DSH_HOME/agent-remote/plugin-settings.json`
 * (`0700` parent dir, `0600` file, zero plaintext passwords).
 * Avoids touching `cordis.patch.yml` and avoids editing own Cordis entry (which would
 * trigger Cordis HMR self-restart and kill a running local `agent-remote serve`).
 */
function writePluginSettingsFile(
  settingsFilePath: string,
  settings: PluginSettingsState,
): void {
  const clean: PluginSettingsState = {
    ...(settings.binaryPath ? { binaryPath: settings.binaryPath } : {}),
    ...(settings.binaryVersion ? { binaryVersion: settings.binaryVersion } : {}),
    ...(settings.releaseBaseUrl ? { releaseBaseUrl: settings.releaseBaseUrl } : {}),
    sandboxFeatureEnabled: settings.sandboxFeatureEnabled ?? false,
    localServer: { ...settings.localServer },
    remoteServers: settings.remoteServers.map(sanitizeCardForStorage),
  };

  const dir = path.dirname(settingsFilePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best effort
    }
  }

  const tmpPath = `${settingsFilePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(clean, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (process.platform !== "win32") {
    fs.chmodSync(tmpPath, 0o600);
  }
  fs.renameSync(tmpPath, settingsFilePath);
}

export async function createAgentRemotePlugin(
  ctx: DshPluginContext,
  options: AgentRemotePluginOptions = {},
): Promise<AgentRemotePluginController> {
  const dshHomePathFn = readCtxService<() => string>(ctx, "dshHomePath");
  const profileCtx = readCtxService<{ dir?: string; home?: string }>(ctx, "profileContext");
  const directHome = readCtxService<string>(ctx, "dshHome");
  const credentialsSvc = readCtxService<DshCredentialsService>(ctx, "credentials");

  const resolvedHomeHint =
    options.dshHome ??
    dshHomePathFn?.() ??
    profileCtx?.home ??
    directHome;
  const dshHome = resolveDshHome(resolvedHomeHint, options.env);
  const settingsFilePath = getPluginSettingsFilePath(dshHome);

  let settings = readPluginSettingsFile(settingsFilePath, options.initialConfig);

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
    resolveExistingBinaryPath: () => binaryManager.resolveExistingBinaryPath(),
    credentials: credentialsSvc,
    config: settings.localServer,
    onStateChange: (state) => {
      if (state.status !== "running") {
        streamHost.disconnect();
        localMembersManager.clearCache();
      }
    },
  });

  const localMembersManager = new LocalMembersManager({
    getWebPort: () => localServerManager.getBoundEndpoints()?.webPort ?? null,
    getControlToken: () => localServerManager.getControlToken(),
    getAdminPassword: () => localServerManager.getAdminPassword(),
    credentials: credentialsSvc,
  });

  const memberDevices = new MemberDevices(path.join(path.dirname(settingsFilePath), "member-devices.json"));
  const streamHost = new AgentShareStreamHost(ctx, () =>
    localServerManager.getConfig().remoteEnabled && localServerManager.getState().status === "running"
      ? localServerManager.deviceGateway
      : null, memberDevices);

  const acpSync = new AcpAdapterSynchronizer(ctx);
  const p2pBridgeManager = new DshRemoteP2pBridgeManager(ctx);
  let cachedNetworkInterfaces: NetworkInterfaceOption[] = [
    {
      address: "0.0.0.0",
      label: "All Interfaces · 0.0.0.0",
      interfaceName: "any",
      kind: "any",
    },
    {
      address: "127.0.0.1",
      label: "Localhost · 127.0.0.1",
      interfaceName: "lo",
      kind: "loopback",
    },
  ];

  const refreshNetworkInterfaces = async (): Promise<NetworkInterfaceOption[]> => {
    try {
      const fn = options.detectNetworkInterfacesFn ?? detectNetworkInterfaces;
      cachedNetworkInterfaces = await fn();
    } catch {
      // Keep last known interfaces
    }
    return cachedNetworkInterfaces;
  };

  const getSandboxCapabilities = (): SandboxCapabilitiesSummary =>
    options.sandboxCapabilitiesOverride ?? localServerManager.getSandboxCapabilities();

  const sessionSandbox = new SessionSandboxController({
    ctx,
    dshHome,
    ensureBinary: () => binaryManager.ensureBinary(),
    resolveExistingBinaryPath: () => binaryManager.resolveExistingBinaryPath(),
    getCapabilities: getSandboxCapabilities,
    workerFactory: options.sandboxWorkerFactory,
    initialFeatureEnabled: settings.sandboxFeatureEnabled ?? false,
  });
  sessionSandbox.init();

  let acpAdapterRecommendedSpec = ACP_ADAPTER_PACKAGE;

  const resolveAcpSpec = async (): Promise<string> => {
    try {
      acpAdapterRecommendedSpec = await resolveRecommendedAcpAdapterSpec({
        ...("dshRuntimeVersion" in options
          ? { dshRuntimeVersion: options.dshRuntimeVersion }
          : {}),
        ...(options.acpRegistryFetchImpl
          ? { fetchImpl: options.acpRegistryFetchImpl }
          : options.fetchImpl
            ? { fetchImpl: options.fetchImpl }
            : {}),
      });
    } catch {
      acpAdapterRecommendedSpec = ACP_ADAPTER_PACKAGE;
    }
    return acpAdapterRecommendedSpec;
  };

  const refreshAcpSpecIfMissing = async (): Promise<void> => {
    if (!detectAcpAdapterInstalled(ctx)) {
      await resolveAcpSpec();
    }
  };

  const refreshSharedMembers = async (): Promise<void> => {
    if (localServerManager.getState().status === "running") {
      await localMembersManager.listMembers().catch(() => {});
    } else {
      localMembersManager.clearCache();
    }
  };

  const triggerBackgroundBinaryEnsure = (): void => {
    void binaryManager
      .ensureBinary()
      .then(async (binPath) => {
        await localServerManager.probeLocalAgents(binPath).catch(() => {});
        await syncAcp().catch(() => {});
      })
      .catch(() => {});
  };

  const persistSettings = async () => {
    settings = {
      ...settings,
      localServer: localServerManager.getConfig(),
      remoteServers: remoteServersManager.listCards(),
    };
    writePluginSettingsFile(settingsFilePath, settings);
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
      resolveCardHost: (card) =>
        card.transport === "dsh-remote-p2p"
          ? p2pBridgeManager.getBridgeAddress(card.id)
          : formatRemoteHostAddress(card.host, card.port),
    });
    await acpSync.sync(entries);
  };

  const remoteServersManager = new RemoteServersManager({
    dshHome,
    ensureBinary: () => binaryManager.ensureBinary(),
    credentials: credentialsSvc,
    initialCards: settings.remoteServers,
    bridgeKey: (id) => p2pBridgeManager.getBridgeKey(id),
    resolveCardHost: async (card, opts) => {
      if (card.transport === "dsh-remote-p2p") {
        if (card.dshRemoteWebPort !== undefined || !getDshRemoteClientStatus(ctx).available) {
          if (opts?.forProbe) throw new Error(card.dshRemoteWebPort !== undefined
            ? "Legacy Remote card. Authorize stream dsh-agent-share/sshDevice and save the card again."
            : STREAM_UPGRADE);
          return undefined;
        }
        if (!card.enabled && !opts?.forProbe) {
          return undefined;
        }
        return await p2pBridgeManager.ensureBridge(card);
      }
      return formatRemoteHostAddress(card.host, card.port);
    },
    onProbeFinished: async (card) => {
      if (card.transport === "dsh-remote-p2p" && !card.enabled) {
        await p2pBridgeManager.closeBridge(card.id);
      }
    },
    onChange: async (cards) => {
      await p2pBridgeManager.syncCards(cards);
      await remoteServersManager.materializeAllCardClientConfigs().catch(() => {});
      await persistSettings();
      await syncAcp();
    },
  });

  const getSnapshot = (): PluginStateSnapshot => {
    const members = localMembersManager.getCachedMembers();
    const dshRemoteHost = streamHost.status(members);
    return {
      hostname: os.hostname(),
      settings: {
        ...settings,
        localServer: localServerManager.getConfig(),
        remoteServers: remoteServersManager.listCards(),
      },
      binary: binaryManager.getStatus(),
      localServer: localServerManager.getState(),
      acpAdapterInstalled: detectAcpAdapterInstalled(ctx),
      acpAdapterRecommendedSpec,
      syncedEntryIds: acpSync.getSyncedEntryIds(),
      dshRemoteHost,
      dshRemoteClient: getDshRemoteClientStatus(ctx),
      networkInterfaces: cachedNetworkInterfaces.map((n) => ({ ...n })),
      sandboxCapabilities: getSandboxCapabilities(),
      sharedMembers: members.map(member => memberDevices.describe(member)),
    };
  };

  const rpc: AgentRemoteRpcApi = {
    async getState() {
      await refreshNetworkInterfaces();
      await refreshAcpSpecIfMissing();
      await refreshSharedMembers();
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
      const binPath = await binaryManager.ensureBinary();
      const cfg = localServerManager.getConfig();
      if (sharingEnabled(cfg) || cfg.exposeLocalRuntime || settings.sandboxFeatureEnabled) {
        await localServerManager.probeLocalAgents(binPath).catch(() => {});
      }
      await syncAcp();
      return getSnapshot();
    },

    async updateLocalServer(patch: Partial<LocalServerConfig>) {
      const prevExpose = localServerManager.getConfig().exposeLocalRuntime;
      await localServerManager.applyConfig(patch);
      if (!localServerManager.getConfig().remoteEnabled) streamHost.disconnect();
      await persistSettings();
      if (
        patch.exposeLocalRuntime === true &&
        !prevExpose &&
        !sharingEnabled(localServerManager.getConfig()) &&
        !binaryManager.resolveExistingBinaryPath()
      ) {
        triggerBackgroundBinaryEnsure();
      }
      await refreshSharedMembers();
      await syncAcp();
      return getSnapshot();
    },

    async suggestLocalPorts(
      input: SuggestLocalPortsInput,
    ): Promise<SuggestedLocalPorts> {
      return await suggestLocalPorts(input, localServerManager.getBoundEndpoints());
    },

    async probeLocalAgents() {
      await localServerManager.probeLocalAgents();
      await syncAcp();
      return getSnapshot();
    },

    async saveRemoteServer(input: RemoteServerInput) {
      const card = await remoteServersManager.saveCard(input);
      // New connections default to enabled. Discover their Agents immediately
      // so the adapter can publish them without a separate Probe click.
      if (card.enabled && !card.agents.length) {
        // The management tool deliberately imports passwordless SSH links.
        // Wait for the user to supply credentials before starting the CLI.
        if (card.authMode === "password" && !await resolveCredentialSecret(
          credentialsSvc, getRemotePasswordCredentialKey(card.id),
        )) return getSnapshot();
        try {
          await remoteServersManager.probeCard(card.id);
        } catch (error) {
          // Keep the saved row and its actionable error (e.g. fingerprint
          // mismatch) visible instead of submitting a second copy on retry.
          if (!remoteServersManager.getCard(card.id)?.lastError) throw error;
        }
      }
      return getSnapshot();
    },

    async deleteRemoteServer(id: string) {
      await remoteServersManager.deleteCard(id);
      return getSnapshot();
    },

    async toggleRemoteServer(id: string, enabled: boolean) {
      if (enabled) {
        const card = remoteServersManager.getCard(id);
        if (card && (!card.agents.length || card.fingerprintMismatch)) {
          await remoteServersManager.probeCard(id);
        } else if (card && !binaryManager.getStatus().binaryPath) {
          await binaryManager.ensureBinary();
        }
      }
      await remoteServersManager.toggleCard(id, enabled);
      return getSnapshot();
    },

    async probeRemoteServer(id: string, probeOpts?: { trustNewFingerprint?: boolean }) {
      await remoteServersManager.probeCard(id, probeOpts);
      return getSnapshot();
    },


    createAgentShareInvite: () => createAgentShareInvite(ctx),
    acceptAgentShareInvite: (code) => acceptAgentShareInvite(ctx, code),
    async listDshRemoteDevices() {
      return await listDshRemoteDevices(ctx);
    },

    async installAcpAdapter() {
      const spec = await resolveAcpSpec();
      const pluginManager = readCtxService<DshPluginManagerService>(
        ctx,
        "pluginManager",
      );
      if (!pluginManager?.installBundle) {
        throw new Error(
          `pluginManager.installBundle is unavailable; run "dsh plugin add ${spec}" manually.`,
        );
      }
      await pluginManager.installBundle(spec);
      await syncAcp();
      return getSnapshot();
    },

    async setSandboxFeatureEnabled(enabled: boolean) {
      const nextEnabled = Boolean(enabled);
      settings = {
        ...settings,
        sandboxFeatureEnabled: nextEnabled,
      };
      await sessionSandbox.setFeatureEnabled(nextEnabled);
      await persistSettings();
      if (nextEnabled) {
        const existingBinary = binaryManager.syncExistingBinary();
        if (!existingBinary) {
          triggerBackgroundBinaryEnsure();
        } else if (
          !options.sandboxCapabilitiesOverride &&
          !localServerManager.hasProbedSandboxCapabilities()
        ) {
          await localServerManager.probeLocalAgents(existingBinary).catch(() => {});
          await syncAcp();
        }
      }
      return getSnapshot();
    },

    async getSessionSandbox(sessionId: string) {
      if (
        !options.sandboxCapabilitiesOverride &&
        !localServerManager.hasProbedSandboxCapabilities()
      ) {
        const readyBinary = binaryManager.resolveExistingBinaryPath();
        if (readyBinary) {
          await localServerManager
            .probeSandboxCapabilities(readyBinary)
            .catch(() => {});
        }
      }
      return sessionSandbox.getState(sessionId);
    },

    async setSessionSandbox(sessionId: string, patch: UpdateSessionSandboxInput) {
      if (
        !options.sandboxCapabilitiesOverride &&
        !localServerManager.hasProbedSandboxCapabilities()
      ) {
        const existingBinary = binaryManager.resolveExistingBinaryPath();
        if (existingBinary) {
          await localServerManager
            .probeSandboxCapabilities(existingBinary)
            .catch(() => {});
        }
      }
      return await sessionSandbox.setState(sessionId, patch);
    },

    async clearSessionSandboxAudit(sessionId: string) {
      return sessionSandbox.clearAudit(sessionId);
    },

    async createSharedMember(input: CreateSharedMemberInput) {
      await localMembersManager.createMember(input);
      return getSnapshot();
    },

    async updateSharedMember(input: UpdateSharedMemberInput) {
      await localMembersManager.updateMember(input);
      return getSnapshot();
    },

    async deleteSharedMember(userId: string) {
      await localMembersManager.deleteMember(userId);
      memberDevices.forget(userId.trim());
      return getSnapshot();
    },
  };

  const disposeSkillAndTool = registerAgentRemoteSkillAndTool(ctx, rpc);

  // Expose Cordis service `agentRemote` for `@deepseek-ai/dsh-typert-loader`
  const serviceWithTypert = Object.assign(rpc, {
    typertRemote: Object.freeze({
      service: rpc,
      serviceKey: TYPERT_NAMESPACE,
      namespace: TYPERT_NAMESPACE,
    }),
  });
  const unprovideService = ctx.provide?.(TYPERT_NAMESPACE, serviceWithTypert);
  let assignedDirectProp = false;
  if (readCtxService(ctx, TYPERT_NAMESPACE) === undefined) {
    try {
      ctx.agentRemote = serviceWithTypert;
      assignedDirectProp = true;
    } catch {
      // Real Cordis 2-arg provide already registered the service
    }
  }

  let unregisterTypert: (() => void) | undefined;
  const typertSvc = readCtxService<DshTypertService>(ctx, "typert");
  const loaderSvc = readCtxService(ctx, "loader");
  if (
    !loaderSvc &&
    typertSvc?.register &&
    !typertSvc.has?.(PLUGIN_ID) &&
    !(typertSvc.listPackages?.({ package: PLUGIN_ID, face: "host" })?.length)
  ) {
    const maybeUnregister = typertSvc.register(TYPERT);
    if (typeof maybeUnregister === "function") {
      unregisterTypert = maybeUnregister;
    }
  }

  // Re-materialize 0600 per-card client configs whenever credentials are updated
  const credentialEventDisposers: Array<() => void> = [];
  if (typeof ctx.on === "function") {
    for (const eventName of [
      "credentials/updated",
      "credentials/reference-updated",
      "credentials/record-updated",
    ]) {
      const off = ctx.on(eventName, () => {
        void remoteServersManager.materializeAllCardClientConfigs().catch(() => {});
      });
      if (typeof off === "function") {
        credentialEventDisposers.push(off);
      }
    }
  }

  let disposed = false;
  // Optional services can arrive after Agent Share or disappear on a Remote reload.
  // Restore saved cards when available and drop all listeners on service disposal.
  ctx.inject?.(["dsHarnessRemoteClient"], () => {
    let attached = true;
    const refresh = async () => {
      if (disposed) return;
      const cards = remoteServersManager.listCards();
      if (!cards.some(card => card.transport === "dsh-remote-p2p")) return;
      await p2pBridgeManager.syncCards(cards);
      if (!attached || disposed) return;
      await remoteServersManager.materializeAllCardClientConfigs();
      if (attached && !disposed) await syncAcp();
    };
    void refresh().catch(() => ctx.logger?.warn?.("Unable to restore Remote SSH streams"));
    return async () => {
      attached = false;
      if (disposed) return;
      await p2pBridgeManager.syncCards([]);
      if (!disposed) await syncAcp();
    };
  });
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    for (const off of credentialEventDisposers) {
      try {
        off();
      } catch {
        // Ignore
      }
    }
    try {
      unregisterTypert?.();
    } catch {
      // Ignore
    }
    try {
      unprovideService?.();
    } catch {
      // Ignore
    }
    if (assignedDirectProp) {
      try {
        if (Object.prototype.hasOwnProperty.call(ctx, TYPERT_NAMESPACE)) {
          delete ctx.agentRemote;
        }
      } catch {
        // Ignore
      }
    }
    try {
      disposeSkillAndTool();
    } catch {
      // Ignore
    }
    await acpSync.dispose();
    await sessionSandbox.dispose();
    streamHost.dispose();
    await p2pBridgeManager.dispose();
    await localServerManager.dispose();
  };

  // Real Cordis `ctx.effect(setup)` runs `setup()` immediately and calls the returned cleanup on dispose!
  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => dispose());
  } else if (typeof ctx.on === "function") {
    ctx.on("dispose", dispose);
  }

  const init = async (): Promise<PluginStateSnapshot> => {
    await refreshNetworkInterfaces();
    await p2pBridgeManager.syncCards(remoteServersManager.listCards()).catch(() => {});
    await remoteServersManager.materializeAllCardClientConfigs().catch(() => {});

    const needsBinary =
      sharingEnabled(settings.localServer) ||
      settings.remoteServers.some((c: RemoteServerCard) => c.enabled);

    if (needsBinary) {
      try {
        await binaryManager.ensureBinary();
        if (sharingEnabled(settings.localServer)) {
          await localServerManager.start();
          await refreshSharedMembers();
        }
        if (sharingEnabled(settings.localServer) || settings.localServer.exposeLocalRuntime) {
          await localServerManager.probeLocalAgents().catch(() => {});
        }
      } catch (err) {
        ctx.logger?.warn?.(
          `[dsh-agent-share] Startup binary/local init warning: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      const readyBinary = binaryManager.syncExistingBinary();
      if (
        readyBinary &&
        (settings.localServer.exposeLocalRuntime ||
          settings.sandboxFeatureEnabled ||
          (!options.sandboxCapabilitiesOverride &&
            !localServerManager.hasProbedSandboxCapabilities()))
      ) {
        await localServerManager
          .probeLocalAgents(readyBinary)
          .catch(() => {});
      }
    }

    await refreshAcpSpecIfMissing();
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
    localMembersManager,
    remoteServersManager,
    p2pBridgeManager,
    acpSync,
    sessionSandbox,
    settingsFilePath,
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
 * and no non-function `Config` export).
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
