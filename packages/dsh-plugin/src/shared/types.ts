export type AgentPlacement = "outside" | "inside";
export type ToolsLocation = "client" | "sandbox";
export type RemoteAuthMode = "password" | "identity";

export type BinaryStatusState =
  | "idle"
  | "checking"
  | "downloading"
  | "verifying"
  | "ready"
  | "error";

export type BinarySource = "custom" | "env" | "cache" | "download" | null;

export interface BinaryStatus {
  state: BinaryStatusState;
  binaryPath: string | null;
  version: string;
  source: BinarySource;
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  error: string | null;
}

export interface LocalServerConfig {
  enabled: boolean;
  baseIp: string;
  sshPort: number;
  webPort: number;
  exposeLocalRuntime: boolean;
  localTools: ToolsLocation;
  preferSandboxPlacement: boolean;
}

export const DEFAULT_LOCAL_SERVER_CONFIG: LocalServerConfig = {
  enabled: false,
  baseIp: "127.0.0.1",
  sshPort: 2222,
  webPort: 3000,
  exposeLocalRuntime: true,
  localTools: "client",
  preferSandboxPlacement: true,
};

export interface ProbedAgentInfo {
  id: string;
  name: string;
  installed?: boolean;
  via: "executable" | "bundled" | null;
  version: string | null;
  agentPlacement: AgentPlacement[];
}

export interface SandboxCapabilitiesSummary {
  canEnforceNoneNetwork: boolean;
  backends?: Array<{ backend: string }>;
  publicOnlyUnavailableReason?: string | null;
}

export interface LocalServerState {
  status: "stopped" | "starting" | "running" | "error";
  pid: number | null;
  webUrl: string | null;
  sshAddress: string | null;
  sshFingerprint: string | null;
  initialAdminPassword: string | null;
  error: string | null;
  agents: ProbedAgentInfo[];
  sandboxAvailable: boolean;
}

export interface FingerprintMismatchInfo {
  expected: string;
  observed: string;
}

export interface RemoteServerCard {
  id: string;
  name: string;
  enabled: boolean;
  host: string;
  port?: number;
  username: string;
  authMode: RemoteAuthMode;
  identityPath?: string;
  fingerprint?: string;
  tools: ToolsLocation;
  placement: AgentPlacement;
  agents: ProbedAgentInfo[];
  lastProbedAt?: string;
  lastError?: string | null;
  fingerprintMismatch?: FingerprintMismatchInfo | null;
}

export interface RemoteServerInput {
  id?: string;
  name: string;
  enabled: boolean;
  host: string;
  port?: number;
  username: string;
  authMode: RemoteAuthMode;
  password?: string;
  identityPath?: string;
  fingerprint?: string;
  tools: ToolsLocation;
  placement: AgentPlacement;
}

export interface AcpAdapterAgentEntry {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  catalogId: string;
}

export interface PluginSettingsState {
  binaryPath?: string;
  binaryVersion?: string;
  releaseBaseUrl?: string;
  localServer: LocalServerConfig;
  remoteServers: RemoteServerCard[];
}

export interface PluginStateSnapshot {
  settings: PluginSettingsState;
  binary: BinaryStatus;
  localServer: LocalServerState;
  acpAdapterInstalled: boolean;
  syncedEntryIds: string[];
}

export interface AgentRemoteRpcApi {
  getState(): Promise<PluginStateSnapshot>;
  setBinaryPath(binaryPath: string): Promise<PluginStateSnapshot>;
  ensureBinary(): Promise<PluginStateSnapshot>;
  updateLocalServer(patch: Partial<LocalServerConfig>): Promise<PluginStateSnapshot>;
  probeLocalAgents(): Promise<PluginStateSnapshot>;
  saveRemoteServer(input: RemoteServerInput): Promise<PluginStateSnapshot>;
  deleteRemoteServer(id: string): Promise<PluginStateSnapshot>;
  toggleRemoteServer(id: string, enabled: boolean): Promise<PluginStateSnapshot>;
  probeRemoteServer(
    id: string,
    options?: { trustNewFingerprint?: boolean },
  ): Promise<PluginStateSnapshot>;
}

export interface DshSettingsService {
  get<T = Record<string, unknown>>(namespace: string): T | undefined | Promise<T | undefined>;
  set<T = Record<string, unknown>>(namespace: string, value: T): void | Promise<void>;
}

export interface DshCredentialsService {
  get(key: string): string | undefined | null | Promise<string | undefined | null>;
  set(key: string, value: string): void | Promise<void>;
  delete?(key: string): void | Promise<void>;
  remove?(key: string): void | Promise<void>;
}

export interface DshSubagentDescriptor {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  catalogId: string;
}

export interface DshSubagentProvider {
  id: string;
  listAgents(): DshSubagentDescriptor[] | Promise<DshSubagentDescriptor[]>;
  resolveLaunch?(
    agentId: string,
  ): Promise<{ command: string; args: string[]; env: Record<string, string> } | null>;
}

export interface DshSubagentsService {
  registerProvider(provider: DshSubagentProvider): (() => void) | void;
  unregisterProvider?(providerId: string): void;
}

export interface DshConfigEditorService {
  get?<T = Record<string, unknown>>(key: string): T | undefined | Promise<T | undefined>;
  set?<T = Record<string, unknown>>(key: string, value: T): void | Promise<void>;
}

export interface DshRemoteService {
  $mount?(namespace: string, api: Record<string, unknown>): (() => void) | void;
  mount?(namespace: string, api: Record<string, unknown>): (() => void) | void;
  provide?(namespace: string, api: Record<string, unknown>): (() => void) | void;
}

export interface DshPluginContext {
  settings?: DshSettingsService;
  configEditor?: DshConfigEditorService;
  credentials?: DshCredentialsService;
  subagents?: DshSubagentsService;
  remote?: DshRemoteService;
  dshHome?: string;
  plugins?: {
    has?(name: string): boolean;
    list?(): string[] | Array<{ name: string }>;
  };
  on?(event: string, listener: (...args: unknown[]) => void): (() => void) | void;
  effect?(disposer: () => void | Promise<void>): void;
  logger?: Pick<Console, "info" | "warn" | "error">;
}

export const PLUGIN_ID = "dsh-plugin-agent-remote";
export const REMOTE_RPC_NAMESPACE = "agent-remote";
export const PLUGIN_SETTINGS_NAMESPACE = "dsh-plugin-agent-remote";
export const ACP_ADAPTER_NAMESPACE = "dsh-acp-adapter";
export const ACP_ADAPTER_PACKAGE = "@zaimokuza/dsh-acp-adapter";
export const ACP_ENTRY_PREFIX = "ar-";
export const DEFAULT_RELEASE_BASE_URL =
  "https://github.com/AkaraChen/agent-remote/releases/latest/download";
export const DEFAULT_BINARY_VERSION = "latest";
