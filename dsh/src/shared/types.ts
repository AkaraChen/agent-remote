export type AgentPlacement = "outside" | "inside";
export type ToolsLocation = "client" | "sandbox";
export type RemoteAuthMode = "password" | "identity" | "device";
export type RemoteTransportMode = "direct" | "dsh-remote-p2p";
export type SandboxNetworkMode = "public-only" | "none";
export type NetworkInterfaceKind =
  | "loopback"
  | "any"
  | "tailscale"
  | "lan"
  | "wan"
  | "other";

export interface NetworkInterfaceOption {
  address: string;
  label: string;
  interfaceName: string;
  kind: NetworkInterfaceKind;
  dnsName?: string;
}

export type SessionSandboxAuditStatus = "ok" | "error" | "denied";

export interface SessionSandboxAuditEvent {
  id: string;
  timestamp: string;
  tool: string;
  summary: string;
  durationMs: number;
  status: SessionSandboxAuditStatus;
}

export interface SessionSandboxState {
  sessionId: string;
  enabled: boolean;
  binaryReady: boolean;
  networkMode: SandboxNetworkMode;
  effectiveNetworkMode: SandboxNetworkMode;
  workspacePath: string | null;
  workerStatus: "idle" | "starting" | "running" | "error";
  workerError: string | null;
  backend: string | null;
  canEnforceNoneNetwork: boolean;
  canEnforcePublicOnlyNetwork: boolean;
  publicOnlyUnavailableReason: string | null;
  auditEvents: SessionSandboxAuditEvent[];
  updatedAt: string;
}

export interface UpdateSessionSandboxInput {
  enabled?: boolean;
  networkMode?: SandboxNetworkMode;
}

export interface DshRemoteHostStatus {
  installed: boolean;
  registered: boolean;
  canInvite?: boolean;
  deviceId?: string;
}

export interface DshRemoteClientStatus {
  canAcceptInvite?: boolean;
  installed?: boolean;
  available: boolean;
}

export interface DshRemoteDeviceInfo {
  authorization?: "agent-share";
  id: string;
  name: string;
  online: boolean;
  platform?: string;
}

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

export function sharingEnabled(config: LocalServerConfig) {
  return config.enabled || config.remoteEnabled === true;
}

export interface LocalServerConfig {
  /** Controls the direct SSH listener only. */
  enabled: boolean;
  configured?: boolean;
  remoteEnabled?: boolean;
  baseIp: string;
  sshPort: number;
  webPort: number;
  exposeLocalRuntime: boolean;
  localTools: ToolsLocation;
  preferSandboxPlacement: boolean;
}

export const DEFAULT_LOCAL_SERVER_CONFIG: LocalServerConfig = {
  enabled: false,
  configured: false,
  remoteEnabled: false,
  baseIp: "127.0.0.1",
  sshPort: 2222,
  webPort: 3000,
  exposeLocalRuntime: false,
  localTools: "client",
  preferSandboxPlacement: true,
};

export interface SuggestLocalPortsInput {
  baseIp: string;
  preferredSshPort?: number;
  preferredWebPort?: number;
}

export interface SuggestedLocalPorts {
  baseIp: string;
  ipBindable: boolean;
  sshPort: number;
  webPort: number;
  sshPortChanged: boolean;
  webPortChanged: boolean;
  error?: string;
}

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
  canEnforcePublicOnlyNetwork?: boolean;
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
  transport?: RemoteTransportMode;
  host: string;
  port?: number;
  dshRemoteDeviceId?: string;
  /** Read-only marker for a pre-PluginStream card. Removed on explicit save. */
  dshRemoteWebPort?: number;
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
  transport?: RemoteTransportMode;
  host: string;
  port?: number;
  dshRemoteDeviceId?: string;
  username?: string;
  authMode?: RemoteAuthMode;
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
  catalogId?: string;
}

export interface PluginSettingsState {
  binaryPath?: string;
  binaryVersion?: string;
  releaseBaseUrl?: string;
  sandboxFeatureEnabled?: boolean;
  localServer: LocalServerConfig;
  remoteServers: RemoteServerCard[];
}

export interface SharedMemberInfo {
  id: string;
  username: string;
  isDevice?: boolean;
  deviceName?: string;
  devicePlatform?: string;
  banned: boolean;
  disabledAgents: string[];
  shareSecret: string | null;
}

export interface CreateSharedMemberInput {
  username: string;
  disabledAgents?: string[];
}

export interface UpdateSharedMemberInput {
  userId: string;
  disabledAgents?: string[];
  enabled?: boolean;
  rotateSecret?: boolean;
}

export interface PluginStateSnapshot {
  hostname?: string;
  settings: PluginSettingsState;
  binary: BinaryStatus;
  localServer: LocalServerState;
  acpAdapterInstalled: boolean;
  acpAdapterRecommendedSpec: string;
  syncedEntryIds: string[];
  dshRemoteHost: DshRemoteHostStatus;
  dshRemoteClient: DshRemoteClientStatus;
  networkInterfaces: NetworkInterfaceOption[];
  sandboxCapabilities: SandboxCapabilitiesSummary;
  sharedMembers: SharedMemberInfo[];
}

export interface AgentRemoteRpcApi {
  getState(): Promise<PluginStateSnapshot>;
  setBinaryPath(binaryPath: string): Promise<PluginStateSnapshot>;
  ensureBinary(): Promise<PluginStateSnapshot>;
  updateLocalServer(patch: Partial<LocalServerConfig>): Promise<PluginStateSnapshot>;
  suggestLocalPorts(input: SuggestLocalPortsInput): Promise<SuggestedLocalPorts>;
  probeLocalAgents(): Promise<PluginStateSnapshot>;
  saveRemoteServer(input: RemoteServerInput): Promise<PluginStateSnapshot>;
  deleteRemoteServer(id: string): Promise<PluginStateSnapshot>;
  toggleRemoteServer(id: string, enabled: boolean): Promise<PluginStateSnapshot>;
  probeRemoteServer(
    id: string,
    options?: { trustNewFingerprint?: boolean },
  ): Promise<PluginStateSnapshot>;
  createAgentShareInvite(): Promise<{ code: string; expiresAt: number }>;
  acceptAgentShareInvite(code: string): Promise<{ hostDeviceId: string; hostName: string }>;
  listDshRemoteDevices(): Promise<DshRemoteDeviceInfo[]>;
  installAcpAdapter(): Promise<PluginStateSnapshot>;
  setSandboxFeatureEnabled(enabled: boolean): Promise<PluginStateSnapshot>;
  getSessionSandbox(sessionId: string): Promise<SessionSandboxState>;
  setSessionSandbox(
    sessionId: string,
    patch: UpdateSessionSandboxInput,
  ): Promise<SessionSandboxState>;
  clearSessionSandboxAudit(sessionId: string): Promise<SessionSandboxState>;
  createSharedMember(input: CreateSharedMemberInput): Promise<PluginStateSnapshot>;
  updateSharedMember(input: UpdateSharedMemberInput): Promise<PluginStateSnapshot>;
  deleteSharedMember(userId: string): Promise<PluginStateSnapshot>;
}

export interface DshSettingsScope {
  get?<T = Record<string, unknown>>(): T | undefined | Promise<T | undefined>;
  replace?<T = Record<string, unknown>>(value: T): void | Promise<void>;
  update?<T = Record<string, unknown>>(patch: Partial<T>): void | Promise<void>;
}

export interface DshSettingsService {
  register?(
    namespace: string,
    options?: Record<string, unknown>,
  ): DshSettingsScope | void;
  describe?(namespace?: string): unknown;
  get?<T = Record<string, unknown>>(namespace: string): T | undefined | Promise<T | undefined>;
  replace?<T = Record<string, unknown>>(namespace: string, value: T): void | Promise<void>;
  update?<T = Record<string, unknown>>(namespace: string, patch: Partial<T>): void | Promise<void>;
  mutate?<T = Record<string, unknown>>(
    namespace: string,
    updater: (current: T | undefined) => T,
  ): void | Promise<void>;
  /** Legacy/test mock fallback */
  set?<T = Record<string, unknown>>(namespace: string, value: T): void | Promise<void>;
}

export interface DshCredentialResolution {
  value: string;
  source?: string;
}

export interface DshCredentialsService {
  resolve?(ref: string): Promise<DshCredentialResolution | undefined> | DshCredentialResolution | undefined;
  describe?(ref: string): unknown;
  set(ref: string, value: string): void | Promise<void>;
  unset?(ref: string): void | Promise<void>;
  /** Legacy/test mock fallbacks */
  get?(key: string): string | undefined | null | Promise<string | undefined | null>;
  delete?(key: string): void | Promise<void>;
  remove?(key: string): void | Promise<void>;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: string; [key: string]: unknown };

export interface SubagentStartRequest {
  prompt: readonly ContentBlock[] | string;
  cwd?: string;
  signal?: AbortSignal;
  parent?: {
    session?: {
      header?: {
        cwd?: string;
      };
    };
  };
}

export interface SubagentRunResult {
  stopReason: "completed" | "aborted" | "error";
  output: ContentBlock[];
  error?: string;
}

export interface SubagentRun {
  id: string;
  localAgent: undefined;
  result: Promise<SubagentRunResult>;
  dispose(): Promise<void> | void;
}

export interface SubagentProvider {
  name: string;
  capabilities: {
    outputSchema: false;
    depthLimit: false;
    toolFilter: false;
    persona: false;
  };
  inheritsParentContext: false;
  start(request: SubagentStartRequest): Promise<SubagentRun>;
}

export interface DshSubagentsService {
  registerProvider(provider: SubagentProvider): (() => void) | void;
  unregisterProvider?(providerName: string): void;
}

export interface CordisEntryLike {
  id?: string;
  options: {
    id?: string;
    name?: string;
    disabled?: boolean;
    config?: Record<string, unknown>;
  };
}

export interface DshConfigEditorService {
  entries(): Iterable<CordisEntryLike> | CordisEntryLike[];
  edit<T = Record<string, unknown>>(
    entry: CordisEntryLike,
    updater: (current: T) => T,
  ): void | Promise<void>;
}

export interface DshSubprocessSpec {
  argv: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: {
    stdin?: "pipe" | "ignore";
    stdout?: "pipe" | "ignore";
    stderr?: "pipe" | "ignore";
  };
  graceMs?: number;
}

export interface DshSubprocessExit {
  exitCode: number | null;
  signal: string | null;
}

export interface DshSubprocessHandle {
  stdin: NodeJS.WritableStream | null;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  done: Promise<DshSubprocessExit>;
  terminate(): void;
}

export interface DshSubprocessService {
  spawn(spec: DshSubprocessSpec): DshSubprocessHandle;
}

export interface DshTypertService {
  has?(pkg: string): boolean;
  register?(manifest: unknown): (() => void) | void;
  listPackages?(filter?: { package?: string; face?: string }): unknown[];
  local?: { get?(endpoint: string): unknown };
}

export interface DshPluginManagerService {
  installBundle?(spec: string): Promise<unknown> | unknown;
}

export interface DshToolOutputDefinition<TInput = Record<string, unknown>, TOutput = { text: string; isError?: boolean }> {
  schema: Record<string, unknown>;
  render(args: TInput, value: TOutput): ContentBlock[];
}

export interface DshToolExecuteContext {
  signal?: AbortSignal;
  sessionId?: string;
}

export interface DshToolDefinition<TInput = Record<string, unknown>, TOutput = { text: string; isError?: boolean }> {
  name: string;
  description: string;
  host?: "independent" | string;
  parameters: Record<string, unknown>;
  output: DshToolOutputDefinition<TInput, TOutput>;
  execute(
    input: TInput,
    context?: DshToolExecuteContext,
  ): Promise<TOutput> | TOutput;
}

export interface DshToolsService {
  register(definition: DshToolDefinition<any, any>): (() => void) | void;
  restrict?(rule: {
    deny?: readonly string[];
    allow?: readonly string[];
  }): (() => void) | void;
}

export interface DshSystemPromptService {
  getContextOrder?(name: string): number;
  context?(entry: {
    name: string;
    order: number;
    text: string | (() => string);
  }): (() => void) | void;
}

export interface DshAgentContextLike {
  tools?: DshToolsService;
  systemPrompt?: DshSystemPromptService;
  get?(name: string): unknown;
  on?(
    event: string,
    listener: (...args: unknown[]) => unknown,
  ): (() => void) | void;
}

export interface DshAgentLike {
  session: {
    id: string;
    header?: {
      cwd?: string;
    };
  };
  ctx: DshAgentContextLike;
}

export interface DshAgentsService {
  list?(): Iterable<DshAgentLike> | DshAgentLike[];
  get?(sessionId: string): DshAgentLike | undefined;
}

export interface DshWorkingDirectoryService {
  get?(session: unknown): string | undefined;
}

export interface DshCommandResult {
  kind: "success" | "error";
  text: string;
}

export interface DshCommandInvocation {
  commandId?: string;
  agent?: DshAgentLike;
  rawInput?: string;
  attachments?: unknown[];
  signal?: AbortSignal;
}

export interface DshCommandsService {
  register?(command: {
    name: string;
    description: string;
    input: { hint: string };
    handler: (
      invocation: DshCommandInvocation,
    ) => Promise<DshCommandResult> | DshCommandResult;
  }): (() => void) | void;
}

export interface DshSkillResourceBase {
  kind: "directory";
  path: string;
}

export interface DshSkillInvocation {
  readonly modelInvocable: boolean;
  readonly userInvocable: boolean;
}

export interface DshSkillCandidate {
  name: string;
  description: string;
  invocation: DshSkillInvocation;
  provider: string;
  source: "bundled" | string;
  rank: number;
  locator: string;
  resourceBase?: DshSkillResourceBase;
}

export interface DshSkillDefinition {
  name: string;
  description: string;
  invocation: DshSkillInvocation;
  provider: string;
  source: "bundled" | string;
  resourceBase?: DshSkillResourceBase;
  content: string;
}

export interface DshSkillProvider {
  name: string;
  list(): Promise<DshSkillCandidate[]>;
  get(candidate: DshSkillCandidate): Promise<DshSkillDefinition>;
}

export interface DshSkillsService {
  registerProvider?(
    create: (control: unknown) => DshSkillProvider,
  ): (() => void) | void;
}

export interface DshPluginContext {
  plugin?(plugin: unknown): unknown;
  inject?(keys: string[], callback: () => () => void): unknown;
  settings?: DshSettingsService;
  configEditor?: DshConfigEditorService;
  credentials?: DshCredentialsService;
  subagents?: DshSubagentsService;
  subprocess?: DshSubprocessService;
  typert?: DshTypertService;
  pluginManager?: DshPluginManagerService;
  tools?: DshToolsService;
  agents?: DshAgentsService;
  workingDirectory?: DshWorkingDirectoryService;
  commands?: DshCommandsService;
  skills?: DshSkillsService;
  agentRemote?: AgentRemoteRpcApi & {
    typertRemote?: Readonly<{
      service: AgentRemoteRpcApi;
      serviceKey: string;
      namespace: string;
    }>;
  };
  fiber?: {
    entry?: CordisEntryLike;
  };
  loader?: {
    entries?(): Iterable<CordisEntryLike> | CordisEntryLike[];
  };
  root?: {
    loader?: {
      entries?(): Iterable<CordisEntryLike> | CordisEntryLike[];
    };
  };
  profileContext?: {
    home?: string;
  };
  dshHomePath?(): string;
  /** Test convenience fallback */
  dshHome?: string;
  provide?(name: string, value?: unknown): (() => void) | void;
  get?(name: string): unknown;
  plugins?: {
    has?(name: string): boolean;
    list?(): string[] | Array<{ name: string }>;
  };
  on?(event: string, listener: (...args: unknown[]) => void): (() => void) | void;
  /**
   * Real Cordis `ctx.effect(setup)`: invokes `setup()` IMMEDIATELY and registers
   * its returned cleanup function to run on plugin dispose.
   */
  effect?(setup: () => (() => void | Promise<void>) | void): void;
  logger?: Pick<Console, "info" | "warn" | "error">;
}

export function readCtxService<T = unknown>(
  ctx: { get?(name: string): unknown } | undefined | null,
  key: string,
): T | undefined {
  if (!ctx) return undefined;
  if (typeof ctx.get === "function") {
    const viaGet = ctx.get(key) as T | undefined;
    if (viaGet !== undefined) return viaGet;
    if (Object.prototype.hasOwnProperty.call(ctx, key)) {
      return (ctx as Record<string, unknown>)[key] as T | undefined;
    }
    return undefined;
  }
  return (ctx as Record<string, unknown>)[key] as T | undefined;
}

export const PLUGIN_ID = "dsh-agent-share";
export const TYPERT_NAMESPACE = "agentRemote";
export const PLUGIN_SETTINGS_NAMESPACE = "dsh-agent-share";
export const ACP_ADAPTER_NAMESPACE = "dsh-acp-adapter";
export const ACP_ADAPTER_PACKAGE = "@zaimokuza/dsh-acp-adapter";
export const ACP_ENTRY_PREFIX = "ar-";
export const ACP_AGENT_ID_PATTERN = /^[a-z][a-z0-9-]*$/;
export const DEFAULT_RELEASE_BASE_URL =
  "https://github.com/AkaraChen/agent-share/releases/latest/download";
export const DEFAULT_BINARY_VERSION = "latest";
