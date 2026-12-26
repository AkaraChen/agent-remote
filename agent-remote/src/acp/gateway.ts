import { dshRoutes } from "../engine/dsh-mcp.ts";
import { startLocalMcpRouter } from "../engine/mcp-bridge.ts";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable, Writable, type Duplex } from "node:stream";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import {
  agent as createAcpAgentApp,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentConnection,
  type AgentContext,
  type ContentBlock,
  type PermissionOption,
  type QuotaPool,
  type SessionConfigSelectOptions,
  type StopReason,
  type ToolKind,
} from "@agentclientprotocol/sdk/unstable";
import {
  defaultRuntimes,
  installedSessionCapabilities,
  UnsupportedOptionError,
  type AvailableInstallation,
  type ModelEntry,
  type Runtime,
  type Session as OarSession,
  type TokenTotals,
} from "@botiverse/oar";
import type { ServedMcpTools } from "@botiverse/oar/mcp";
import { approvalOf, promptAndWait } from "@botiverse/oar/observe";
import { eq } from "drizzle-orm";
import {
  computeEffectiveAgents,
  probeHostAgents,
  type AgentProbeFn,
} from "../agents/index.ts";
import {
  resolveHostStaticApiKeyForAgent,
  type HostApiKeyResolverFn,
} from "../credentials/index.ts";
import { user as userTable, type AppDatabase } from "../db/index.ts";
import {
  getServerSettingsRaw,
  parseJsonStringArray,
} from "../db/settings.ts";
import {
  buildOarSessionOptions,
  createSandboxedExecutableWrapper,
  isDestructiveWorkspaceTool,
  startClientMcpBridge,
  startHostUnixRelay,
  translateAccountUsageToQuotaPools,
  translateOarEventToAcpUpdates,
  translateOarTokenTotalsToAcpUsage,
  type ClientMcpBridge,
  type HostUnixRelay,
  type OpenReverseTunnelStreamFn,
  type ParsedAcpExecCommand,
} from "../engine/index.ts";
import {
  issueSessionProxyToken,
  revokeSessionProxyToken,
  type SessionProxyTokenStore,
} from "../proxy/index.ts";
import {
  assertPlacementAllowed,
  probeSandboxCapabilities,
} from "../sandbox/index.ts";
import { serveWorkspaceMcp, type AuthorizeToolCallFn } from "../tools/index.ts";
import { assertSafeClientWorkspaceCwd } from "../tools/workspace-path.ts";
import {
  MODEL_CONFIG_ID,
  REASONING_EFFORT_CONFIG_ID,
  WORKSPACE_TOOLS_CONFIG_ID,
  buildSessionConfigOptions,
  discoverRuntimeModels,
  resolveEffectiveOarModelAndEffort,
} from "./model-catalog.ts";
import { forkHistory, withForkHistory } from "./fork-history.ts";
import {
  appendAcpSessionEvent,
  copyAcpSessionEvents,
  createAcpSession,
  getAcpSessionEvents,
  getNextSessionEventSeq,
  getUserAcpSession,
  listUserAcpSessions,
  updateAcpSession,
} from "./store.ts";

export interface AuthenticatedSshUser {
  id: string;
  username: string;
  name: string;
  role: string;
  disabledAgents: string[];
}

export type AcpChannelTransport =
  | Duplex
  | {
      readable: Readable;
      writable: Writable;
    };

export interface AcpGatewayOptions {
  channel: AcpChannelTransport;
  db: AppDatabase;
  user: AuthenticatedSshUser;
  execCommand: ParsedAcpExecCommand;
  dataDir: string;
  /** When set, runs in local direct-stdio mode (in-process host MCP for `--tools client` instead of SSH reverse tunnel). */
  localMode?: {
    allowHome?: boolean;
  };
  /** Additional host paths explicitly denied inside sandboxes (e.g. server SQLite DB directory). */
  extraDeniedPaths?: readonly string[];
  runtimes?: readonly Runtime[];
  probeAgents?: AgentProbeFn;
  resolveHostApiKey?: HostApiKeyResolverFn;
  openReverseStream?: OpenReverseTunnelStreamFn;
  forwardBindAddr?: string;
  proxyServerPort?: number;
  proxyTokenStore?: SessionProxyTokenStore;
  onCleanupComplete?: () => void;
}

interface ActiveManagedSession {
  readonly sessionId: string;
  readonly cwd: string;
  selectedTools: "client" | "sandbox";
  workspaceRoot: string;
  effectiveInstallation: AvailableInstallation;
  mcpEndpoint?: { url: string; token: string };
  extraEnv?: Record<string, string | null>;
  oarSession: OarSession | null;
  oarDirty: boolean;
  pendingResumeNativeSessionId?: string;
  unsubscribeEvents: () => void;
  unsubscribeRawEvents: () => void;
  authorizeToolCall: AuthorizeToolCallFn;
  clientMcpBridge?: ClientMcpBridge;
  sandboxMcpServer?: ServedMcpTools;
  proxyRelay?: HostUnixRelay;
  mcpRelay?: HostUnixRelay;
  proxySocketPath?: string;
  proxyProvider?: string;
  proxyToken?: string;
  sessionTempDir?: string;
  clientStubDir?: string;
  usableModels: readonly ModelEntry[];
  selectedModel?: string;
  selectedEffort?: string;
  hasCompletedTurn: boolean;
  latestTurnTokens: TokenTotals | null;
  nextSeq: number;
  allowedAlwaysTools: Set<string>;
  activeTurnAbort: AbortController | null;
  pendingUpdates: Promise<void>;
  disposed: boolean;
}

function isValidSelectOptionValue(
  options: SessionConfigSelectOptions,
  value: string,
): boolean {
  for (const item of options) {
    if ("options" in item && Array.isArray(item.options)) {
      if (item.options.some((opt) => opt.value === value)) {
        return true;
      }
    } else if ("value" in item && item.value === value) {
      return true;
    }
  }
  return false;
}

function extractPromptText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      parts.push(block.text);
    } else if (block.type === "resource" && "text" in block.resource) {
      parts.push(block.resource.text);
    } else if (block.type === "resource_link") {
      parts.push(block.uri);
    }
  }
  return parts.join("\n");
}

function toolKindForName(toolName: string): ToolKind {
  const lower = toolName.toLowerCase();
  if (lower === "read") return "read";
  if (lower === "write" || lower === "edit") return "edit";
  if (lower === "bash") return "execute";
  if (lower === "glob" || lower === "grep") return "search";
  return "other";
}

function buildDefaultPermissionOptions(dsh: boolean): PermissionOption[] {
  const options: PermissionOption[] = [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
    { optionId: "allow_always", name: "Allow for this session", kind: "allow_always" },
    { optionId: "reject_once", name: "Reject", kind: "reject_once" },
  ];
  return dsh ? options.filter(option => option.kind !== "allow_always") : options;
}

function deriveSessionTitle(promptText: string): string {
  const trimmed = promptText.trim().replace(/\s+/g, " ");
  if (trimmed.length <= 80) return trimmed;
  return `${trimmed.slice(0, 77)}...`;
}

/**
 * Validates that the requested agent is permitted for the authenticated user and
 * that the requested placement satisfies the hard static-API-key invariant.
 */
export async function validateAcpExecAdmission(options: {
  db: AppDatabase;
  user: AuthenticatedSshUser;
  execCommand: ParsedAcpExecCommand;
  runtimes?: readonly Runtime[];
  probeAgents?: AgentProbeFn;
  resolveHostApiKey?: HostApiKeyResolverFn;
}): Promise<{
  runtime: Runtime;
  installation: AvailableInstallation;
  hasStaticApiKey: boolean;
}> {
  const runtimeList = options.runtimes ?? defaultRuntimes.list();
  const probeFn =
    options.probeAgents ?? (() => probeHostAgents({ runtimes: runtimeList }));
  const resolveHostApiKey = options.resolveHostApiKey ?? resolveHostStaticApiKeyForAgent;

  const [probed, settings] = await Promise.all([
    probeFn(),
    Promise.resolve(getServerSettingsRaw(options.db)),
  ]);

  // Reload live user state from DB so ban / disabledAgents changes take effect immediately.
  const freshUser = options.db
    .select({ banned: userTable.banned, disabledAgents: userTable.disabledAgents })
    .from(userTable)
    .where(eq(userTable.id, options.user.id))
    .get();
  if (!freshUser || freshUser.banned) {
    throw new Error(`User "${options.user.username}" is banned or no longer exists.`);
  }
  const effectiveUserDisabled = parseJsonStringArray(freshUser.disabledAgents);

  const effective = computeEffectiveAgents(
    probed,
    settings,
    effectiveUserDisabled,
    resolveHostApiKey,
  );
  const allowedAgent = effective.find((a) => a.id === options.execCommand.agentId);
  if (!allowedAgent) {
    throw new Error(
      `Agent "${options.execCommand.agentId}" is not available or disabled for user "${options.user.username}".`,
    );
  }

  const hasStaticApiKey = resolveHostApiKey(options.execCommand.agentId) !== null;
  assertPlacementAllowed({
    placement: options.execCommand.placement,
    hasStaticApiKey,
  });

  const runtime = runtimeList.find((rt) => rt.id === options.execCommand.agentId);
  if (!runtime || !runtime.installation) {
    throw new Error(`Runtime "${options.execCommand.agentId}" is not registered on this server.`);
  }

  const snap = await runtime.installation({ timeoutMs: 5000 });
  if (snap.kind !== "available") {
    throw new Error(`Runtime "${options.execCommand.agentId}" is not installed on this server.`);
  }

  return {
    runtime,
    installation: snap,
    hasStaticApiKey,
  };
}

/**
 * Runs a standard ACP v1 server over an SSH `exec` channel using
 * `@agentclientprotocol/sdk` (`agent()` + `ndJsonStream`) backed by `@botiverse/oar`.
 */
export async function serveAcpOverChannel(
  options: AcpGatewayOptions,
): Promise<{ connection: AgentConnection; dispose: () => Promise<void> }> {
  const resolveHostApiKey = options.resolveHostApiKey ?? resolveHostStaticApiKeyForAgent;
  const admission = await validateAcpExecAdmission({
    db: options.db,
    user: options.user,
    execCommand: options.execCommand,
    runtimes: options.runtimes,
    probeAgents: options.probeAgents,
    resolveHostApiKey,
  });

  const managedSessions = new Map<string, ActiveManagedSession>();
  let connectionClosed = false;
  let isDshClient = false;

  const QUOTA_CACHE_TTL_MS = 30_000;
  let cachedQuotaPools: { pools: QuotaPool[]; fetchedAt: number } | null = null;
  const readQuotaPools = async (forceRefresh = false): Promise<QuotaPool[]> => {
    if (typeof admission.runtime.accountUsage !== "function") {
      return [];
    }
    if (
      !forceRefresh &&
      cachedQuotaPools &&
      Date.now() - cachedQuotaPools.fetchedAt < QUOTA_CACHE_TTL_MS
    ) {
      return cachedQuotaPools.pools;
    }
    try {
      const snapshot = await admission.runtime.accountUsage(admission.installation, {
        timeoutMs: 10_000,
        limitResetDetails: false,
      });
      const pools = translateAccountUsageToQuotaPools(options.execCommand.agentId, snapshot);
      cachedQuotaPools = { pools, fetchedAt: Date.now() };
      return pools;
    } catch (err) {
      return [
        {
          poolId: options.execCommand.agentId,
          label: options.execCommand.agentId,
          state: "unavailable",
          meters: [],
          _meta: {
            kind: "error",
            reason: err instanceof Error ? err.message : String(err),
          },
        },
      ];
    }
  };

  const canUseClientTools =
    Boolean(options.localMode) ||
    (options.execCommand.mcpPort !== undefined &&
      Boolean(options.execCommand.mcpToken) &&
      Boolean(options.openReverseStream));
  const canUseSandboxTools = probeSandboxCapabilities().canEnforceNoneNetwork;
  const supportsWorkspaceToolsSwitch = canUseClientTools && canUseSandboxTools;
  const buildToolsConfig = (currentTools: "client" | "sandbox") => ({
    supported: !isDshClient && supportsWorkspaceToolsSwitch,
    currentTools,
  });

  function requireDshWorkspace(tools: string | null | undefined) {
    if (isDshClient && (tools ?? options.execCommand.tools) !== "client") {
      throw RequestError.invalidParams(
        "DSH uses the local workspace. Start a new local workspace session to continue.",
      );
    }
  }

  const revokeToken = (token: string) => {
    if (options.proxyTokenStore) {
      options.proxyTokenStore.revoke(token);
    } else {
      revokeSessionProxyToken(token);
    }
  };

  const issueToken = (input: {
    agentId: string;
    provider: string;
    upstreamBaseUrl: string;
    apiKey: string;
  }) => {
    if (options.proxyTokenStore) {
      return options.proxyTokenStore.issue(input);
    }
    return issueSessionProxyToken(input);
  };

  const disposeManagedSession = async (managed: ActiveManagedSession): Promise<void> => {
    if (managed.disposed) return;
    managed.disposed = true;
    managedSessions.delete(managed.sessionId);

    managed.activeTurnAbort?.abort();
    managed.activeTurnAbort = null;
    managed.unsubscribeEvents();
    managed.unsubscribeRawEvents();

    managed.clientMcpBridge?.abortInFlight();

    const activeOar = managed.oarSession;
    managed.oarSession = null;
    if (activeOar) {
      try {
        await activeOar.abort().catch(() => {});
        await activeOar.dispose().catch(() => {});
      } catch {
        // Best-effort OAR disposal
      }
    }

    if (managed.clientMcpBridge) {
      await managed.clientMcpBridge.close().catch(() => {});
      managed.clientMcpBridge = undefined;
    }
    if (managed.sandboxMcpServer) {
      await managed.sandboxMcpServer.close().catch(() => {});
      managed.sandboxMcpServer = undefined;
    }
    if (managed.mcpRelay) {
      await managed.mcpRelay.close().catch(() => {});
      managed.mcpRelay = undefined;
    }
    if (managed.proxyRelay) {
      await managed.proxyRelay.close().catch(() => {});
      managed.proxyRelay = undefined;
    }

    if (managed.proxyToken) {
      revokeToken(managed.proxyToken);
      managed.proxyToken = undefined;
    }

    if (managed.sessionTempDir) {
      fs.rmSync(managed.sessionTempDir, { recursive: true, force: true });
      managed.sessionTempDir = undefined;
    }
    if (managed.clientStubDir) {
      fs.rmSync(managed.clientStubDir, { recursive: true, force: true });
      managed.clientStubDir = undefined;
    }
  };

  const disposeAll = async (): Promise<void> => {
    if (connectionClosed) return;
    connectionClosed = true;
    const all = Array.from(managedSessions.values());
    await Promise.all(all.map((m) => disposeManagedSession(m)));
    options.onCleanupComplete?.();
  };

  const persistAndSendUpdate = (
    managed: ActiveManagedSession,
    client: AgentContext,
    update: SessionUpdate,
  ): void => {
    if (managed.disposed || connectionClosed) return;
    const seq = managed.nextSeq++;
    try {
      appendAcpSessionEvent(options.db, {
        sessionId: managed.sessionId,
        seq,
        update,
      });
    } catch {
      // Avoid crashing stream on transient DB write error
    }
    managed.pendingUpdates = managed.pendingUpdates
      .then(() =>
        client.notify("session/update", {
          sessionId: managed.sessionId,
          update,
        }),
      )
      .catch(() => {});
  };

  const buildToolAuthorizer = (
    sessionId: string,
    allowedAlwaysTools: Set<string>,
    client: AgentContext,
  ): AuthorizeToolCallFn => {
    return async (req) => {
      if (req.readOnly || !isDestructiveWorkspaceTool(req.toolName)) {
        return { allowed: true };
      }
      if (!isDshClient && allowedAlwaysTools.has(req.toolName)) {
        return { allowed: true };
      }
      if (req.signal.aborted || connectionClosed) {
        return { allowed: false, reason: "Session cancelled or disconnected" };
      }

      const toolCallId = `perm_${crypto.randomUUID()}`;
      const response = await client.request("session/request_permission", {
        sessionId,
        toolCall: {
          toolCallId,
          title: `Allow ${req.toolName}?`,
          name: req.toolName,
          kind: toolKindForName(req.toolName),
          status: "pending",
          rawInput: req.input,
        },
        options: buildDefaultPermissionOptions(isDshClient),
      });

      if (response.outcome.outcome === "cancelled") {
        return { allowed: false, reason: "Permission request cancelled by user" };
      }

      const selected = response.outcome.optionId;
      if (!isDshClient && selected === "allow_always") {
        allowedAlwaysTools.add(req.toolName);
        return { allowed: true };
      }
      if (selected === "allow_once") {
        return { allowed: true };
      }
      return {
        allowed: false,
        reason: `Tool "${req.toolName}" was rejected by user`,
      };
    };
  };

  const attachOarSessionListeners = (
    managed: ActiveManagedSession,
    oarSession: OarSession,
    client: AgentContext,
  ): void => {
    managed.unsubscribeEvents = oarSession.events((event) => {
      if (event.kind === "usage") {
        const reported = event.usage.tokens ?? event.usage.total;
        if (reported) {
          managed.latestTurnTokens = reported;
        }
      }
      const updates = translateOarEventToAcpUpdates(event);
      for (const update of updates) {
        persistAndSendUpdate(managed, client, update);
      }
    });

    // Route native OAR `approvals: "host"` toApp requests to ACP `session/request_permission`.
    managed.unsubscribeRawEvents = oarSession.rawEvents((record) => {
      if (
        record.kind === "request" &&
        record.direction === "toApp" &&
        record.body.kind === "native" &&
        oarSession.answerApproval
      ) {
        const prompt = approvalOf(record.body.type, record.body.native);
        if (!prompt) return;

        void (async () => {
          try {
            const acpOptions: PermissionOption[] =
              prompt.options.length > 0
                ? prompt.options.map((opt) => ({
                    optionId: opt.optionId,
                    name: opt.label ?? opt.optionId,
                    kind:
                      opt.kind === "allow_once" ||
                      opt.kind === "allow_always" ||
                      opt.kind === "reject_once" ||
                      opt.kind === "reject_always"
                        ? opt.kind
                        : "allow_once",
                  }))
                : buildDefaultPermissionOptions(isDshClient);

            const res = await client.request("session/request_permission", {
              sessionId: managed.sessionId,
              toolCall: {
                toolCallId: prompt.action.toolCallId ?? record.id,
                title: prompt.action.title ?? prompt.action.toolName ?? "Approval required",
                name: prompt.action.toolName ?? null,
                kind: toolKindForName(prompt.action.toolName ?? ""),
                status: "pending",
                rawInput: prompt.action.input,
              },
              options: acpOptions,
            });

            if (res.outcome.outcome === "cancelled") {
              await oarSession.answerApproval?.(record.id, { kind: "cancel" });
            } else {
              const chosen = res.outcome.optionId;
              const matched = prompt.options.find((o) => o.optionId === chosen);
              if (matched) {
                await oarSession.answerApproval?.(record.id, {
                  kind: "option",
                  optionId: matched.optionId,
                });
              } else if (!prompt.options.length && (chosen === "allow_once" || (!isDshClient && chosen === "allow_always"))) {
                await oarSession.answerApproval?.(record.id, { kind: "allow_once" });
              } else {
                await oarSession.answerApproval?.(record.id, {
                  kind: "reject",
                  reason: "Rejected by user",
                });
              }
            }
          } catch {
            await oarSession.answerApproval?.(record.id, { kind: "cancel" }).catch(() => {});
          }
        })();
      }
    });
  };

  const validateLocalClientCwd = (
    sessionCwd: string,
    tools: "client" | "sandbox" = options.execCommand.tools,
  ): string => {
    const targetCwd = path.resolve(sessionCwd);
    if (!options.localMode || tools !== "client") {
      return targetCwd;
    }
    try {
      assertSafeClientWorkspaceCwd(targetCwd, options.localMode.allowHome);
    } catch (err) {
      throw RequestError.invalidParams(
        err instanceof Error ? err.message : String(err),
      );
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(targetCwd);
    } catch {
      throw RequestError.invalidParams(
        `Workspace directory does not exist: "${targetCwd}"`,
      );
    }
    if (!stat.isDirectory()) {
      throw RequestError.invalidParams(
        `Workspace path is not a directory: "${targetCwd}"`,
      );
    }
    return targetCwd;
  };

  const discoverModelsForCwd = async (
    sessionCwd: string,
    tools: "client" | "sandbox" = options.execCommand.tools,
  ): Promise<readonly ModelEntry[]> => {
    let listingCwd: string;
    if (options.localMode && tools === "client") {
      listingCwd = validateLocalClientCwd(sessionCwd, tools);
    } else {
      listingCwd = options.dataDir;
    }
    return discoverRuntimeModels({
      runtime: admission.runtime,
      installation: admission.installation,
      agentId: options.execCommand.agentId,
      placement: options.execCommand.placement,
      cwd: listingCwd,
      dataDir: options.dataDir,
      useDiskCache: Boolean(options.localMode),
    });
  };

  const isEffortOpenError = (err: unknown): boolean => {
    if (err && typeof err === "object" && "option" in err && err.option === "effort") {
      return true;
    }
    const msg = err instanceof Error ? err.message : String(err);
    return /\beffort\b/i.test(msg);
  };

  const openOarSessionWithFallbacks = async (params: {
    managed: ActiveManagedSession;
    model?: string;
    effort?: string;
    resumeNativeSessionId?: string;
  }): Promise<OarSession> => {
    const { managed, model, effort, resumeNativeSessionId } = params;
    const baseOpts = {
      cwd: managed.workspaceRoot,
      runtime: admission.runtime,
      installation: managed.effectiveInstallation,
      mcpEndpoint: managed.mcpEndpoint,
      dshRoutes: [...(managed.clientMcpBridge?.dshRoutes.values() ?? [])],
      tokenFileDir: managed.sessionTempDir,
      env: managed.extraEnv,
      model,
    };

    const tryOpen = (opts: { resume?: string; effort?: string }) =>
      admission.runtime.session(
        managed.effectiveInstallation,
        buildOarSessionOptions({
          ...baseOpts,
          ...(opts.resume ? { resumeNativeSessionId: opts.resume } : {}),
          ...(opts.effort ? { effort: opts.effort } : {}),
        }),
      );

    try {
      return await tryOpen({ resume: resumeNativeSessionId, effort });
    } catch (firstErr) {
      if (resumeNativeSessionId) {
        // If failure looks like an effort refusal on a valid resume, preserve resume
        // and drop effort first; otherwise try a fresh session preserving effort first.
        if (effort && isEffortOpenError(firstErr)) {
          try {
            return await tryOpen({ resume: resumeNativeSessionId });
          } catch {
            return await tryOpen({});
          }
        }
        try {
          return await tryOpen({ effort });
        } catch (freshErr) {
          if (effort) {
            return await tryOpen({});
          }
          throw freshErr;
        }
      }
      if (effort) {
        return await tryOpen({});
      }
      throw firstErr;
    }
  };

  const ensureLiveOarSession = async (
    managed: ActiveManagedSession,
    client: AgentContext,
  ): Promise<OarSession> => {
    if (managed.oarSession !== null && !managed.oarDirty) {
      return managed.oarSession;
    }

    const oldSession = managed.oarSession;
    const oldNativeId = oldSession?.id;
    if (oldSession) {
      managed.unsubscribeEvents();
      managed.unsubscribeRawEvents();
      managed.unsubscribeEvents = () => {};
      managed.unsubscribeRawEvents = () => {};
      managed.oarSession = null;
      await oldSession.dispose().catch(() => {});
    }

    const effective = resolveEffectiveOarModelAndEffort({
      usableModels: managed.usableModels,
      selectedModel: managed.selectedModel,
      selectedEffort: managed.selectedEffort,
    });

    const resumeNativeSessionId = managed.hasCompletedTurn
      ? (oldNativeId ?? managed.pendingResumeNativeSessionId)
      : managed.pendingResumeNativeSessionId;

    const nextOarSession = await openOarSessionWithFallbacks({
      managed,
      model: effective.model,
      effort: effective.effort,
      resumeNativeSessionId,
    });

    managed.oarSession = nextOarSession;
    managed.oarDirty = false;
    managed.pendingResumeNativeSessionId = undefined;
    attachOarSessionListeners(managed, nextOarSession, client);

    updateAcpSession(options.db, managed.sessionId, {
      nativeSessionId: nextOarSession.id,
    });

    return nextOarSession;
  };

  const startToolsBackend = async (params: {
    sessionId: string;
    sessionCwd: string;
    tools: "client" | "sandbox";
    sessionTempDir?: string;
    authorizeToolCall: AuthorizeToolCallFn;
    existingClientStubDir?: string;
  }): Promise<{
    workspaceRoot: string;
    clientStubDir?: string;
    clientMcpBridge?: ClientMcpBridge;
    sandboxMcpServer?: ServedMcpTools;
    mcpEndpoint?: { url: string; token: string };
    mcpPortForRelay?: number;
  }> => {
    let workspaceRoot: string;
    let clientStubDir = params.existingClientStubDir;
    let clientMcpBridge: ClientMcpBridge | undefined;
    let sandboxMcpServer: ServedMcpTools | undefined;
    let mcpEndpoint: { url: string; token: string } | undefined;
    let mcpPortForRelay: number | undefined;

    if (params.tools === "client") {
      if (options.localMode) {
        workspaceRoot = validateLocalClientCwd(params.sessionCwd, "client");
        sandboxMcpServer = await serveWorkspaceMcp({
          workspaceRoot,
          bashMode: "host",
          authorizeToolCall: params.authorizeToolCall,
        });
        const localAuthHeader = sandboxMcpServer.server.headers?.Authorization ?? "";
        const localToken = localAuthHeader.replace(/^Bearer\s+/i, "");
        mcpEndpoint = {
          url: sandboxMcpServer.server.url,
          token: localToken,
        };
        const localUrlPort = new URL(sandboxMcpServer.server.url).port;
        mcpPortForRelay = localUrlPort ? Number(localUrlPort) : undefined;
        if (isDshClient && mcpPortForRelay) {
          clientMcpBridge = await startLocalMcpRouter(mcpPortForRelay, localToken);
          mcpEndpoint = { url: clientMcpBridge.url, token: clientMcpBridge.token };
          mcpPortForRelay = clientMcpBridge.port;
        }
      } else {
        // NEVER pass the client's remote filesystem path as the server-side OAR cwd:
        // cross-machine paths don't exist on the server (ENOENT) and colliding paths
        // would expose host owner directories to outside-sandbox agents.
        clientStubDir =
          clientStubDir ??
          path.resolve(
            options.dataDir,
            "client-stubs",
            options.user.id,
            params.sessionId,
          );
        fs.mkdirSync(clientStubDir, { recursive: true, mode: 0o700 });
        workspaceRoot = clientStubDir;

        if (
          options.execCommand.mcpPort !== undefined &&
          options.execCommand.mcpToken &&
          options.openReverseStream
        ) {
          clientMcpBridge = await startClientMcpBridge({
            forwardBindAddr: options.forwardBindAddr ?? "127.0.0.1",
            forwardBindPort: options.execCommand.mcpPort,
            clientMcpToken: options.execCommand.mcpToken,
            openReverseStream: options.openReverseStream,
            authorizeToolCall: params.authorizeToolCall,
          });
          mcpEndpoint = {
            url: clientMcpBridge.url,
            token: clientMcpBridge.token,
          };
          mcpPortForRelay = clientMcpBridge.port;
        }
      }
    } else {
      // Tool = sandbox
      workspaceRoot = options.localMode
        ? path.resolve(options.dataDir, "local-workspaces", params.sessionId)
        : path.resolve(
            options.dataDir,
            "workspaces",
            options.user.id,
            params.sessionId,
          );
      fs.mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
      sandboxMcpServer = await serveWorkspaceMcp({
        workspaceRoot,
        bashMode: "sandbox",
        sandbox: {
          networkMode: "none",
          sessionTempDir: params.sessionTempDir,
          extraDeniedPaths: options.extraDeniedPaths,
        },
        authorizeToolCall: params.authorizeToolCall,
      });
      const sandboxAuthHeader = sandboxMcpServer.server.headers?.Authorization ?? "";
      const sandboxToken = sandboxAuthHeader.replace(/^Bearer\s+/i, "");
      mcpEndpoint = {
        url: sandboxMcpServer.server.url,
        token: sandboxToken,
      };
      const sandboxUrlPort = new URL(sandboxMcpServer.server.url).port;
      mcpPortForRelay = sandboxUrlPort ? Number(sandboxUrlPort) : undefined;
    }

    return {
      workspaceRoot,
      clientStubDir,
      clientMcpBridge,
      sandboxMcpServer,
      mcpEndpoint,
      mcpPortForRelay,
    };
  };

  const configureInsideToolsRelay = async (params: {
    sessionTempDir: string;
    workspaceRoot: string;
    proxySocketPath: string;
    proxyToken: string;
    proxyProvider: string;
    mcpPortForRelay?: number;
    mcpEndpoint?: { url: string; token: string };
  }): Promise<{
    mcpRelay?: HostUnixRelay;
    effectiveInstallation: AvailableInstallation;
    extraEnv?: Record<string, string | null>;
  }> => {
    let mcpSocketPath: string | undefined;
    let mcpRelay: HostUnixRelay | undefined;
    if (params.mcpPortForRelay !== undefined) {
      mcpSocketPath = path.join(params.sessionTempDir, "mcp.sock");
      mcpRelay = await startHostUnixRelay({
        socketPath: mcpSocketPath,
        targetPort: params.mcpPortForRelay,
      });
    }

    const relaySpec = {
      proxySocketPath: params.proxySocketPath,
      proxySessionToken: params.proxyToken,
      agentId: options.execCommand.agentId,
      provider: params.proxyProvider,
      ...(mcpSocketPath ? { mcpSocketPath } : {}),
      ...(params.mcpPortForRelay !== undefined ? { mcpPort: params.mcpPortForRelay } : {}),
      ...(params.mcpEndpoint ? { mcpToken: params.mcpEndpoint.token } : {}),
    };

    if (admission.installation.via === "executable") {
      const wrapperPath = createSandboxedExecutableWrapper({
        sessionTempDir: params.sessionTempDir,
        workspaceRoot: params.workspaceRoot,
        realCommand: admission.installation.command,
        spec: relaySpec,
        extraDeniedPaths: options.extraDeniedPaths,
      });
      return {
        mcpRelay,
        effectiveInstallation: {
          ...admission.installation,
          command: wrapperPath,
        },
      };
    }

    // Bundled / in-process runtime: expose ONLY the UDS relay & ar_sess_* token
    // (never the real API key) so the runtime runs its child inside MXC bubblewrap.
    return {
      mcpRelay,
      effectiveInstallation: admission.installation,
      extraEnv: {
        AGENT_REMOTE_PLACEMENT: "inside",
        AGENT_REMOTE_SANDBOX_TEMP_DIR: params.sessionTempDir,
        AGENT_REMOTE_WORKSPACE_ROOT: params.workspaceRoot,
        AGENT_REMOTE_PROXY_SOCKET: params.proxySocketPath,
        AGENT_REMOTE_PROXY_TOKEN: params.proxyToken,
        AGENT_REMOTE_PROXY_PROVIDER: params.proxyProvider,
        ...(mcpSocketPath ? { AGENT_REMOTE_MCP_SOCKET: mcpSocketPath } : {}),
        ...(params.mcpPortForRelay !== undefined
          ? { AGENT_REMOTE_MCP_PORT: String(params.mcpPortForRelay) }
          : {}),
        ...(params.mcpEndpoint ? { AGENT_REMOTE_MCP_TOKEN: params.mcpEndpoint.token } : {}),
      },
    };
  };

  function syncDshServers(managed: ActiveManagedSession, servers: unknown) {
    const routes = managed.clientMcpBridge?.dshRoutes;
    if (!isDshClient || !routes || servers === undefined) return;
    const next = dshRoutes(servers);
    if (routes.size === next.length && next.every(item => routes.get(item.route)?.name === item.name)) return;
    routes.clear();
    for (const target of next) routes.set(target.route, target);
    // Runtime MCP options are fixed at open. Reopen on the next prompt.
    managed.oarDirty = true;
  }

  const prepareManagedSession = async (params: {
    sessionId: string;
    sessionCwd: string;
    selectedTools: "client" | "sandbox";
    client: AgentContext;
    resumeNativeSessionId?: string;
    usableModels: readonly ModelEntry[];
    selectedModel?: string;
    selectedEffort?: string;
    hasCompletedTurn: boolean;
    initialNextSeq: number;
  }): Promise<ActiveManagedSession> => {
    const allowedAlwaysTools = new Set<string>();
    const authorizeToolCall = buildToolAuthorizer(
      params.sessionId,
      allowedAlwaysTools,
      params.client,
    );

    let proxyRelay: HostUnixRelay | undefined;
    let mcpRelay: HostUnixRelay | undefined;
    let proxySocketPath: string | undefined;
    let proxyProvider: string | undefined;
    let clientMcpBridge: ClientMcpBridge | undefined;
    let sandboxMcpServer: ServedMcpTools | undefined;
    let sessionTempDir: string | undefined;
    let proxyToken: string | undefined;

    const needsTempDir =
      params.selectedTools === "sandbox" ||
      options.execCommand.placement === "inside" ||
      (params.selectedTools === "client" &&
        (Boolean(options.localMode) ||
          (options.execCommand.mcpPort !== undefined &&
            Boolean(options.execCommand.mcpToken) &&
            Boolean(options.openReverseStream))));
    if (needsTempDir) {
      sessionTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-remote-sess-"));
      if (process.platform !== "win32") {
        fs.chmodSync(sessionTempDir, 0o700);
      }
    }

    let workspaceRoot: string;
    let clientStubDir: string | undefined;
    let mcpEndpoint: { url: string; token: string } | undefined;
    let mcpPortForRelay: number | undefined;

    try {
      const backend = await startToolsBackend({
        sessionId: params.sessionId,
        sessionCwd: params.sessionCwd,
        tools: params.selectedTools,
        sessionTempDir,
        authorizeToolCall,
      });
      workspaceRoot = backend.workspaceRoot;
      clientStubDir = backend.clientStubDir;
      clientMcpBridge = backend.clientMcpBridge;
      sandboxMcpServer = backend.sandboxMcpServer;
      mcpEndpoint = backend.mcpEndpoint;
      mcpPortForRelay = backend.mcpPortForRelay;

      let effectiveInstallation: AvailableInstallation = admission.installation;
      let extraEnv: Record<string, string | null> | undefined;

      if (options.execCommand.placement === "inside") {
        const hostResolved = resolveHostApiKey(options.execCommand.agentId);
        if (!hostResolved || !hostResolved.apiKey.trim()) {
          throw new Error(
            `Static API key is required for agent "${options.execCommand.agentId}" when placement="inside".`,
          );
        }
        if (!options.proxyServerPort) {
          throw new Error("StaticApiKeyProxy server port is not configured on this server.");
        }
        if (!sessionTempDir) {
          throw new Error("Missing sessionTempDir for inside sandbox placement.");
        }

        proxyProvider = hostResolved.provider;
        const upstreamBaseUrl = hostResolved.upstreamBaseUrl;

        const issued = issueToken({
          agentId: options.execCommand.agentId,
          provider: proxyProvider,
          upstreamBaseUrl,
          apiKey: hostResolved.apiKey,
        });
        proxyToken = issued.token;

        proxySocketPath = path.join(sessionTempDir, "proxy.sock");
        proxyRelay = await startHostUnixRelay({
          socketPath: proxySocketPath,
          targetPort: options.proxyServerPort,
        });

        const insideCfg = await configureInsideToolsRelay({
          sessionTempDir,
          workspaceRoot,
          proxySocketPath,
          proxyToken,
          proxyProvider,
          mcpPortForRelay,
          mcpEndpoint,
        });
        mcpRelay = insideCfg.mcpRelay;
        effectiveInstallation = insideCfg.effectiveInstallation;
        extraEnv = insideCfg.extraEnv;
      }

      const managed: ActiveManagedSession = {
        sessionId: params.sessionId,
        cwd: params.sessionCwd,
        selectedTools: params.selectedTools,
        workspaceRoot,
        effectiveInstallation,
        mcpEndpoint,
        extraEnv,
        oarSession: null,
        oarDirty: true,
        pendingResumeNativeSessionId: params.resumeNativeSessionId,
        unsubscribeEvents: () => {},
        unsubscribeRawEvents: () => {},
        authorizeToolCall,
        clientMcpBridge,
        sandboxMcpServer,
        proxyRelay,
        mcpRelay,
        proxySocketPath,
        proxyProvider,
        proxyToken,
        sessionTempDir,
        clientStubDir,
        usableModels: params.usableModels,
        selectedModel: params.selectedModel,
        selectedEffort: params.selectedEffort,
        hasCompletedTurn: params.hasCompletedTurn,
        latestTurnTokens: null,
        nextSeq: params.initialNextSeq,
        allowedAlwaysTools,
        activeTurnAbort: null,
        pendingUpdates: Promise.resolve(),
        disposed: false,
      };

      managedSessions.set(params.sessionId, managed);
      return managed;
    } catch (err) {
      if (clientMcpBridge) await clientMcpBridge.close().catch(() => {});
      if (sandboxMcpServer) await sandboxMcpServer.close().catch(() => {});
      if (mcpRelay) await mcpRelay.close().catch(() => {});
      if (proxyRelay) await proxyRelay.close().catch(() => {});
      if (proxyToken) revokeToken(proxyToken);
      if (sessionTempDir) fs.rmSync(sessionTempDir, { recursive: true, force: true });
      if (clientStubDir) fs.rmSync(clientStubDir, { recursive: true, force: true });
      throw err;
    }
  };

  const supportsNativeFork = !installedSessionCapabilities(
    admission.runtime, admission.installation,
  ).refusedSessionOptions?.fork;

  const acpApp = createAcpAgentApp({ name: "agent-remote" })
    .onRequest("initialize", async ({ params }) => {
      // A binary choice lets the DSH adapter forward each decision to native approval.
      const name = params.clientInfo?.name;
      isDshClient = name === "@zaimokuza/dsh-acp-adapter" || name === "dsh-agent-share";
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: {
            http: true,
          },
          sessionCapabilities: {
            list: {},
            fork: {},
          },
          ...(typeof admission.runtime.accountUsage === "function" ? { quota: {} } : {}),
        },
        agentInfo: {
          name: "agent-remote",
          version: "0.1.0",
        },
      };
    })
    .onRequest("quota/status", async () => ({ pools: await readQuotaPools() }))
    .onRequest("session/new", async ({ params, client }) => {
      const sessionId = crypto.randomUUID();
      const sessionCwd = params.cwd || options.execCommand.cwd || process.cwd();
      requireDshWorkspace(options.execCommand.tools);
      const initialTools: "client" | "sandbox" = options.execCommand.tools;

      // Validate local workspace cwd BEFORE listModels or DB writes so unsafe
      // paths ($HOME, /) never invoke runtime.listModels or leave dirty rows.
      if (options.localMode && initialTools === "client") {
        validateLocalClientCwd(sessionCwd, initialTools);
      }

      const usableModels = await discoverModelsForCwd(sessionCwd, initialTools);
      const builtConfig = buildSessionConfigOptions({
        usableModels,
        toolsConfig: buildToolsConfig(initialTools),
      });

      createAcpSession(options.db, {
        id: sessionId,
        userId: options.user.id,
        agentId: options.execCommand.agentId,
        cwd: sessionCwd,
        placement: options.execCommand.placement,
        model: builtConfig.selectedModel ?? null,
        effort: builtConfig.selectedEffort ?? null,
        toolsLocation: initialTools,
      });

      try {
        const managed = await prepareManagedSession({
          sessionId,
          sessionCwd,
          selectedTools: initialTools,
          client,
          usableModels,
          selectedModel: builtConfig.selectedModel,
          selectedEffort: builtConfig.selectedEffort,
          hasCompletedTurn: false,
          initialNextSeq: 0,
        });
        syncDshServers(managed, params.mcpServers);

        return {
          sessionId,
          ...(builtConfig.configOptions ? { configOptions: builtConfig.configOptions } : {}),
        };
      } catch (err) {
        updateAcpSession(options.db, sessionId, { status: "error" });
        throw err;
      }
    })
    .onRequest("session/fork", async ({ params, client }) => {
      // DSH can also request a historical Codex message via metadata.
      const jetbrains = params._meta?.jetbrains as { air?: { fork?: unknown } } | undefined;
      if (params.cursorId != null || jetbrains?.air?.fork != null) {
        throw RequestError.invalidParams("Only whole-session forks are available.");
      }
      const source = getUserAcpSession(options.db, {
        sessionId: params.sessionId,
        userId: options.user.id,
        agentId: options.execCommand.agentId,
      });
      if (!source) throw RequestError.resourceNotFound(params.sessionId);
      requireDshWorkspace(source.toolsLocation);
      const nativeId = source.nativeSessionId;
      const nativeFork = supportsNativeFork && source.pendingForkSeq === null;
      if ((nativeFork && !nativeId) || managedSessions.get(source.id)?.activeTurnAbort) {
        throw RequestError.invalidParams("Fork requires an idle session with saved native context.");
      }
      const sessionCwd = params.cwd || source.cwd;
      const selectedTools = source.toolsLocation === "client" || source.toolsLocation === "sandbox"
        ? source.toolsLocation : options.execCommand.tools;
      if (options.localMode && selectedTools === "client") {
        validateLocalClientCwd(sessionCwd, selectedTools);
      }
      const initialNextSeq = getNextSessionEventSeq(options.db, source.id);
      const usableModels = await discoverModelsForCwd(sessionCwd, selectedTools);
      const config = buildSessionConfigOptions({
        usableModels, preferredModel: source.model, preferredEffort: source.effort,
        toolsConfig: buildToolsConfig(selectedTools),
      });
      const sessionId = crypto.randomUUID();
      const managed = await prepareManagedSession({
        sessionId, sessionCwd, selectedTools, client, usableModels,
        selectedModel: config.selectedModel, selectedEffort: config.selectedEffort,
        hasCompletedTurn: true, initialNextSeq,
      });
      syncDshServers(managed, params.mcpServers);
      try {
        let child: OarSession | undefined;
        if (nativeFork && nativeId) {
          // Never retry a failed fork as a resume: it would bind the parent to the child.
          const effective = resolveEffectiveOarModelAndEffort({
            usableModels, selectedModel: config.selectedModel, selectedEffort: config.selectedEffort,
          });
          try {
            child = await admission.runtime.session(managed.effectiveInstallation, {
              ...buildOarSessionOptions({
                cwd: managed.workspaceRoot, runtime: admission.runtime,
                installation: managed.effectiveInstallation, mcpEndpoint: managed.mcpEndpoint,
                dshRoutes: [...(managed.clientMcpBridge?.dshRoutes.values() ?? [])],
                tokenFileDir: managed.sessionTempDir, env: managed.extraEnv,
                model: effective.model, effort: effective.effort, resumeNativeSessionId: nativeId,
              }),
              fork: {},
            });
          } catch (error) {
            // Some ACP agents advertise capabilities only after the subprocess starts.
            if (!(error instanceof UnsupportedOptionError && error.option === "fork")) throw error;
          }
        }
        if (managed.disposed || connectionClosed) {
          await child?.dispose();
          throw RequestError.invalidParams("Connection closed during fork.");
        }
        if (child) {
          if (!child.id || child.id === nativeId) {
            await child.dispose();
            throw RequestError.invalidParams("Runtime did not create an independent session.");
          }
          managed.oarSession = child;
          managed.oarDirty = false;
          attachOarSessionListeners(managed, child, client);
        } else {
          // Text forks open lazily like session/new. The stored cutoff survives
          // reconnects and excludes the child's own prompts on retries.
          if (!forkHistory(getAcpSessionEvents(options.db, source.id))) {
            throw RequestError.invalidParams("A text fork requires a saved assistant response.");
          }
          managed.hasCompletedTurn = false;
        }
        options.db.transaction((tx) => {
          if (getNextSessionEventSeq(tx, source.id) !== initialNextSeq) {
            throw RequestError.invalidParams("Source changed during fork.");
          }
          createAcpSession(tx, {
            id: sessionId, userId: source.userId, agentId: source.agentId,
            cwd: sessionCwd, placement: options.execCommand.placement,
            model: config.selectedModel, effort: config.selectedEffort, toolsLocation: selectedTools,
            nativeSessionId: child?.id, pendingForkSeq: child ? null : initialNextSeq,
            title: child ? source.title : "[文本分叉] " + (source.title ?? "").replace(/^\[文本分叉\] /, ""),
          });
          copyAcpSessionEvents(tx, source.id, sessionId, { excludeUsageUpdates: !child });
        });
        return { sessionId, configOptions: config.configOptions, _meta: { "agent-share/forkMode": child ? "native" : "text" } };
      } catch (error) {
        await disposeManagedSession(managed);
        throw error;
      }
    })
    .onRequest("session/set_config_option", async ({ params }) => {
      const managed = managedSessions.get(params.sessionId);
      if (!managed || managed.disposed) {
        throw RequestError.invalidParams(
          `Unknown or inactive session "${params.sessionId}".`,
        );
      }
      if (managed.activeTurnAbort !== null) {
        throw RequestError.invalidParams(
          "Cannot change session configuration while a turn is running.",
        );
      }

      const currentBuilt = buildSessionConfigOptions({
        usableModels: managed.usableModels,
        preferredModel: managed.selectedModel,
        preferredEffort: managed.selectedEffort,
        toolsConfig: buildToolsConfig(managed.selectedTools),
      });
      const targetOption = currentBuilt.configOptions?.find(
        (opt) => opt.id === params.configId,
      );
      if (!targetOption || targetOption.type !== "select") {
        throw RequestError.invalidParams(
          `Unknown configId "${params.configId}".`,
        );
      }
      if (
        typeof params.value !== "string" ||
        !isValidSelectOptionValue(targetOption.options, params.value)
      ) {
        throw RequestError.invalidParams(
          `Invalid value "${String(params.value)}" for configId "${params.configId}".`,
        );
      }

      if (params.configId === WORKSPACE_TOOLS_CONFIG_ID) {
        const nextTools = params.value as "client" | "sandbox";
        if (nextTools !== managed.selectedTools) {
          // Validate local workspace cwd BEFORE tearing down the active tools backend.
          if (nextTools === "client" && options.localMode) {
            validateLocalClientCwd(managed.cwd, "client");
          }

          // Cleanly dispose any existing OAR session and never reuse nativeSessionId
          // across workspace boundary switches.
          if (managed.oarSession) {
            managed.unsubscribeEvents();
            managed.unsubscribeRawEvents();
            managed.unsubscribeEvents = () => {};
            managed.unsubscribeRawEvents = () => {};
            const oldOar = managed.oarSession;
            managed.oarSession = null;
            await oldOar.abort().catch(() => {});
            await oldOar.dispose().catch(() => {});
          }
          managed.pendingResumeNativeSessionId = undefined;
          managed.oarDirty = true;

          // Cleanly tear down previous tools MCP server/bridge and inside MCP relay.
          if (managed.clientMcpBridge) {
            managed.clientMcpBridge.abortInFlight();
            await managed.clientMcpBridge.close().catch(() => {});
            managed.clientMcpBridge = undefined;
          }
          if (managed.sandboxMcpServer) {
            await managed.sandboxMcpServer.close().catch(() => {});
            managed.sandboxMcpServer = undefined;
          }
          if (managed.mcpRelay) {
            await managed.mcpRelay.close().catch(() => {});
            managed.mcpRelay = undefined;
          }

          if (!managed.sessionTempDir) {
            managed.sessionTempDir = fs.mkdtempSync(
              path.join(os.tmpdir(), "agent-remote-sess-"),
            );
            if (process.platform !== "win32") {
              fs.chmodSync(managed.sessionTempDir, 0o700);
            }
          }

          const nextBackend = await startToolsBackend({
            sessionId: managed.sessionId,
            sessionCwd: managed.cwd,
            tools: nextTools,
            sessionTempDir: managed.sessionTempDir,
            authorizeToolCall: managed.authorizeToolCall,
            existingClientStubDir: managed.clientStubDir,
          });

          let nextEffectiveInstallation: AvailableInstallation = admission.installation;
          let nextExtraEnv: Record<string, string | null> | undefined;
          let nextMcpRelay: HostUnixRelay | undefined;

          if (options.execCommand.placement === "inside") {
            if (
              !managed.sessionTempDir ||
              !managed.proxySocketPath ||
              !managed.proxyToken ||
              !managed.proxyProvider
            ) {
              throw new Error("Missing inside sandbox relay context for workspace switch.");
            }
            const insideCfg = await configureInsideToolsRelay({
              sessionTempDir: managed.sessionTempDir,
              workspaceRoot: nextBackend.workspaceRoot,
              proxySocketPath: managed.proxySocketPath,
              proxyToken: managed.proxyToken,
              proxyProvider: managed.proxyProvider,
              mcpPortForRelay: nextBackend.mcpPortForRelay,
              mcpEndpoint: nextBackend.mcpEndpoint,
            });
            nextMcpRelay = insideCfg.mcpRelay;
            nextEffectiveInstallation = insideCfg.effectiveInstallation;
            nextExtraEnv = insideCfg.extraEnv;
          }

          managed.selectedTools = nextTools;
          managed.workspaceRoot = nextBackend.workspaceRoot;
          managed.clientStubDir = nextBackend.clientStubDir;
          managed.clientMcpBridge = nextBackend.clientMcpBridge;
          managed.sandboxMcpServer = nextBackend.sandboxMcpServer;
          managed.mcpEndpoint = nextBackend.mcpEndpoint;
          managed.mcpRelay = nextMcpRelay;
          managed.effectiveInstallation = nextEffectiveInstallation;
          managed.extraEnv = nextExtraEnv;
          managed.oarDirty = true;

          updateAcpSession(options.db, managed.sessionId, {
            toolsLocation: nextTools,
            nativeSessionId: null,
          });
        }

        const updatedBuilt = buildSessionConfigOptions({
          usableModels: managed.usableModels,
          preferredModel: managed.selectedModel,
          preferredEffort: managed.selectedEffort,
          toolsConfig: buildToolsConfig(managed.selectedTools),
        });
        return {
          configOptions: updatedBuilt.configOptions ?? [],
        };
      }

      const nextModel =
        params.configId === MODEL_CONFIG_ID ? params.value : managed.selectedModel;
      const nextEffort =
        params.configId === REASONING_EFFORT_CONFIG_ID
          ? params.value
          : managed.selectedEffort;

      const prevEffective = resolveEffectiveOarModelAndEffort({
        usableModels: managed.usableModels,
        selectedModel: managed.selectedModel,
        selectedEffort: managed.selectedEffort,
      });
      const nextEffective = resolveEffectiveOarModelAndEffort({
        usableModels: managed.usableModels,
        selectedModel: nextModel,
        selectedEffort: nextEffort,
      });

      managed.selectedModel = nextModel;
      managed.selectedEffort = nextEffort;

      if (managed.oarSession === null) {
        managed.oarDirty = true;
      } else if (
        prevEffective.model !== nextEffective.model ||
        prevEffective.effort !== nextEffective.effort
      ) {
        if (typeof managed.oarSession.configure === "function") {
          const outcome = await managed.oarSession.configure({
            ...(nextEffective.model !== undefined ? { model: nextEffective.model } : {}),
            effort: nextEffective.effort ?? null,
          });
          managed.oarDirty = outcome.kind !== "accepted";
        } else {
          // Defer subprocess reopen until next session/prompt so consecutive
          // model + reasoning_effort changes coalesce into a single reopen.
          managed.oarDirty = true;
        }
      }

      updateAcpSession(options.db, managed.sessionId, {
        model: nextModel ?? null,
        effort: nextEffort ?? null,
        ...(managed.oarSession ? { nativeSessionId: managed.oarSession.id } : {}),
      });

      const updatedBuilt = buildSessionConfigOptions({
        usableModels: managed.usableModels,
        preferredModel: managed.selectedModel,
        preferredEffort: managed.selectedEffort,
        toolsConfig: buildToolsConfig(managed.selectedTools),
      });

      return {
        configOptions: updatedBuilt.configOptions ?? [],
      };
    })
    .onRequest("session/prompt", async ({ params, signal, client }) => {
      const managed = managedSessions.get(params.sessionId);
      if (!managed || managed.disposed) {
        const row = getUserAcpSession(options.db, {
          sessionId: params.sessionId,
          userId: options.user.id,
          agentId: options.execCommand.agentId,
        });
        if (!row) {
          throw RequestError.resourceNotFound(params.sessionId);
        }
        throw RequestError.invalidParams(
          `Session "${params.sessionId}" is not loaded on this connection. Call session/load first.`,
        );
      }

      if (managed.activeTurnAbort) throw RequestError.invalidParams("Session already has an active turn.");
      const promptText = extractPromptText(params.prompt);
      if (!promptText) {
        throw RequestError.invalidParams("Prompt must contain at least one text block.");
      }

      const row = getUserAcpSession(options.db, {
        sessionId: managed.sessionId, userId: options.user.id, agentId: options.execCommand.agentId,
      });
      if (!row) throw RequestError.resourceNotFound(managed.sessionId);
      const history = row.pendingForkSeq === null ? undefined
        : forkHistory(getAcpSessionEvents(options.db, row.id, row.pendingForkSeq));
      if (row.pendingForkSeq !== null && !history) throw RequestError.invalidParams("Fork history is unavailable.");

      // Persist user message chunk in acpSessionEvents (not re-sent as agent output,
      // only stored for session/load history replay).
      const userSeq = managed.nextSeq++;
      appendAcpSessionEvent(options.db, {
        sessionId: managed.sessionId,
        seq: userSeq,
        update: {
          sessionUpdate: "user_message_chunk",
          content: {
            type: "text",
            text: promptText,
          },
        },
      });

      const turnAbort = new AbortController();
      managed.activeTurnAbort = turnAbort;
      const onReqAbort = () => turnAbort.abort();
      signal.addEventListener("abort", onReqAbort, { once: true });

      try {
        managed.latestTurnTokens = null;
        const liveOarSession = await ensureLiveOarSession(managed, client);
        const run = await promptAndWait(liveOarSession, history ? withForkHistory(history, promptText) : promptText, {
          signal: turnAbort.signal,
        });

        await managed.pendingUpdates;
        managed.hasCompletedTurn = true;

        const existingRow = getUserAcpSession(options.db, {
          sessionId: managed.sessionId,
          userId: options.user.id,
          agentId: options.execCommand.agentId,
        });
        updateAcpSession(options.db, managed.sessionId, {
          nativeSessionId: liveOarSession.id,
          ...(history && run.kind === "ended" && run.outcome.kind === "completed" ? { pendingForkSeq: null } : {}),
          ...(!existingRow?.title ? { title: deriveSessionTitle(promptText) } : {}),
        });

        if (
          run.kind === "ended" &&
          run.outcome.kind === "failed" &&
          run.outcome.failure === "quota"
        ) {
          if (typeof admission.runtime.accountUsage === "function") {
            cachedQuotaPools = null;
            await client
              .notify("quota/status_update", { pools: await readQuotaPools(true) })
              .catch(() => {});
          }
          throw new RequestError(
            -32003,
            run.outcome.reason || "Quota exceeded",
            {
              poolId: options.execCommand.agentId,
              ...(run.outcome.resetsAt ? { resetsAt: run.outcome.resetsAt } : {}),
              ...(run.outcome.rateLimitType
                ? { rateLimitType: run.outcome.rateLimitType }
                : {}),
            },
          );
        }

        let stopReason: StopReason = "end_turn";
        if (run.kind === "interrupted") {
          stopReason = "cancelled";
        } else if (run.kind === "rejected") {
          stopReason = "refusal";
        } else if (run.kind === "ended") {
          if (run.outcome.kind === "aborted") {
            stopReason = "cancelled";
          } else if (run.outcome.kind === "failed") {
            stopReason = "refusal";
          }
        }

        let rawTokens: TokenTotals | null = managed.latestTurnTokens;
        if (!rawTokens && typeof liveOarSession.usage === "function") {
          try {
            const usageRes = await liveOarSession.usage();
            if (usageRes.value.total) {
              rawTokens = usageRes.value.total;
            }
          } catch {
            // Best-effort usage read; never fail a completed turn.
          }
        }
        const usage = rawTokens ? translateOarTokenTotalsToAcpUsage(rawTokens) : undefined;

        return { stopReason, ...(usage ? { usage } : {}) };
      } finally {
        signal.removeEventListener("abort", onReqAbort);
        if (managed.activeTurnAbort === turnAbort) {
          managed.activeTurnAbort = null;
        }
      }
    })
    .onNotification("session/cancel", async ({ params }) => {
      const managed = managedSessions.get(params.sessionId);
      if (!managed || managed.disposed) return;
      managed.activeTurnAbort?.abort();
      managed.clientMcpBridge?.abortInFlight();
      await managed.oarSession?.abort().catch(() => {});
    })
    .onRequest("session/list", async ({ params }) => {
      const sessions = listUserAcpSessions(options.db, {
        userId: options.user.id,
        agentId: options.execCommand.agentId,
        cwd: params.cwd ?? undefined,
      });
      return { sessions };
    })
    .onRequest("session/load", async ({ params, client }) => {
      const row = getUserAcpSession(options.db, {
        sessionId: params.sessionId,
        userId: options.user.id,
        agentId: options.execCommand.agentId,
      });
      if (!row) {
        throw RequestError.resourceNotFound(params.sessionId);
      }

      requireDshWorkspace(row.toolsLocation);
      const historyUpdates = getAcpSessionEvents(options.db, row.id);
      let lastUsageUpdateIdx = -1;
      for (let i = historyUpdates.length - 1; i >= 0; i--) {
        if (historyUpdates[i]?.sessionUpdate === "usage_update") {
          lastUsageUpdateIdx = i;
          break;
        }
      }
      for (let i = 0; i < historyUpdates.length; i++) {
        const update = historyUpdates[i]!;
        if (update.sessionUpdate === "usage_update" && i !== lastUsageUpdateIdx) {
          continue;
        }
        await client.notify("session/update", {
          sessionId: row.id,
          update,
        });
      }

      let managed = managedSessions.get(row.id);
      let configOptions = managed
        ? buildSessionConfigOptions({
            usableModels: managed.usableModels,
            preferredModel: managed.selectedModel,
            preferredEffort: managed.selectedEffort,
            toolsConfig: buildToolsConfig(managed.selectedTools),
          }).configOptions
        : undefined;

      if (!managed) {
        const sessionCwd = params.cwd || row.cwd;
        const restoredTools: "client" | "sandbox" =
          row.toolsLocation === "sandbox" || row.toolsLocation === "client"
            ? row.toolsLocation
            : options.execCommand.tools;
        if (options.localMode && restoredTools === "client") {
          validateLocalClientCwd(sessionCwd, restoredTools);
        }
        const usableModels = await discoverModelsForCwd(sessionCwd, restoredTools);
        const builtConfig = buildSessionConfigOptions({
          usableModels,
          preferredModel: row.model,
          preferredEffort: row.effort,
          toolsConfig: buildToolsConfig(restoredTools),
        });
        const nextSeq = getNextSessionEventSeq(options.db, row.id);
        managed = await prepareManagedSession({
          sessionId: row.id,
          sessionCwd,
          selectedTools: restoredTools,
          client,
          resumeNativeSessionId: row.nativeSessionId ?? undefined,
          usableModels,
          selectedModel: builtConfig.selectedModel,
          selectedEffort: builtConfig.selectedEffort,
          hasCompletedTurn:
            row.pendingForkSeq === null &&
            historyUpdates.some((u) => u.sessionUpdate !== "usage_update"),
          initialNextSeq: nextSeq,
        });
        configOptions = builtConfig.configOptions;
      }
      syncDshServers(managed, params.mcpServers);

      return configOptions ? { configOptions } : {};
    });

  const isSplitTransport =
    "readable" in options.channel &&
    "writable" in options.channel &&
    !(options.channel instanceof Readable);
  const readableStream: Readable = isSplitTransport
    ? (options.channel as { readable: Readable; writable: Writable }).readable
    : (options.channel as Duplex);
  const writableStream: Writable = isSplitTransport
    ? (options.channel as { readable: Readable; writable: Writable }).writable
    : (options.channel as Duplex);

  const webWritable = Writable.toWeb(writableStream) as unknown as WritableStream<Uint8Array>;
  const webReadable = Readable.toWeb(readableStream) as unknown as ReadableStream<Uint8Array>;
  const acpStream = ndJsonStream(webWritable, webReadable);
  const connection = acpApp.connect(acpStream);

  void connection.closed.then(() => disposeAll());
  readableStream.once("close", () => {
    void disposeAll();
  });
  readableStream.once("error", () => {
    void disposeAll();
  });
  if (isSplitTransport) {
    writableStream.once("close", () => {
      void disposeAll();
    });
    writableStream.once("error", () => {
      void disposeAll();
    });
  }

  return {
    connection,
    dispose: disposeAll,
  };
}
