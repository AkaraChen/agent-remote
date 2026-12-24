import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable, Writable, type Duplex } from "node:stream";
import {
  agent as createAcpAgentApp,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentConnection,
  type AgentContext,
  type ContentBlock,
  type PermissionOption,
  type SessionUpdate,
  type StopReason,
  type ToolKind,
} from "@agentclientprotocol/sdk";
import {
  defaultRuntimes,
  type AvailableInstallation,
  type Runtime,
  type Session as OarSession,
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
  translateOarEventToAcpUpdates,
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
import { assertPlacementAllowed } from "../sandbox/index.ts";
import { serveWorkspaceMcp, type AuthorizeToolCallFn } from "../tools/index.ts";
import { assertSafeClientWorkspaceCwd } from "../tools/workspace-path.ts";
import {
  appendAcpSessionEvent,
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
  oarSession: OarSession;
  unsubscribeEvents: () => void;
  unsubscribeRawEvents: () => void;
  clientMcpBridge?: ClientMcpBridge;
  sandboxMcpServer?: ServedMcpTools;
  relays: HostUnixRelay[];
  proxyToken?: string;
  sessionTempDir?: string;
  clientStubDir?: string;
  nextSeq: number;
  allowedAlwaysTools: Set<string>;
  activeTurnAbort: AbortController | null;
  pendingUpdates: Promise<void>;
  disposed: boolean;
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

function buildDefaultPermissionOptions(): PermissionOption[] {
  return [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
    { optionId: "allow_always", name: "Allow for this session", kind: "allow_always" },
    { optionId: "reject_once", name: "Reject", kind: "reject_once" },
  ];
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

    try {
      await managed.oarSession.abort().catch(() => {});
      await managed.oarSession.dispose().catch(() => {});
    } catch {
      // Best-effort OAR disposal
    }

    if (managed.clientMcpBridge) {
      await managed.clientMcpBridge.close().catch(() => {});
    }
    if (managed.sandboxMcpServer) {
      await managed.sandboxMcpServer.close().catch(() => {});
    }
    for (const relay of managed.relays) {
      await relay.close().catch(() => {});
    }
    managed.relays = [];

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
      if (allowedAlwaysTools.has(req.toolName)) {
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
        options: buildDefaultPermissionOptions(),
      });

      if (response.outcome.outcome === "cancelled") {
        return { allowed: false, reason: "Permission request cancelled by user" };
      }

      const selected = response.outcome.optionId;
      if (selected === "allow_always") {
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

  const openManagedOarSession = async (params: {
    sessionId: string;
    sessionCwd: string;
    client: AgentContext;
    resumeNativeSessionId?: string;
    initialNextSeq: number;
  }): Promise<ActiveManagedSession> => {
    const allowedAlwaysTools = new Set<string>();
    const authorizeToolCall = buildToolAuthorizer(
      params.sessionId,
      allowedAlwaysTools,
      params.client,
    );

    const relays: HostUnixRelay[] = [];
    let clientMcpBridge: ClientMcpBridge | undefined;
    let sandboxMcpServer: ServedMcpTools | undefined;
    let sessionTempDir: string | undefined;
    let proxyToken: string | undefined;

    const needsTempDir =
      options.execCommand.tools === "sandbox" ||
      options.execCommand.placement === "inside" ||
      (options.execCommand.tools === "client" &&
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
      if (options.execCommand.tools === "client") {
        if (options.localMode) {
          const targetCwd = path.resolve(params.sessionCwd);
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

          workspaceRoot = targetCwd;
          sandboxMcpServer = await serveWorkspaceMcp({
            workspaceRoot,
            bashMode: "host",
            authorizeToolCall,
          });
          const localAuthHeader = sandboxMcpServer.server.headers?.Authorization ?? "";
          const localToken = localAuthHeader.replace(/^Bearer\s+/i, "");
          mcpEndpoint = {
            url: sandboxMcpServer.server.url,
            token: localToken,
          };
          const localUrlPort = new URL(sandboxMcpServer.server.url).port;
          mcpPortForRelay = localUrlPort ? Number(localUrlPort) : undefined;
        } else {
          // NEVER pass the client's remote filesystem path as the server-side OAR cwd:
          // cross-machine paths don't exist on the server (ENOENT) and colliding paths
          // would expose host owner directories to outside-sandbox agents.
          clientStubDir = path.resolve(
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
              authorizeToolCall,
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
            sessionTempDir,
            extraDeniedPaths: options.extraDeniedPaths,
          },
          authorizeToolCall,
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

        const provider = hostResolved.provider;
        const upstreamBaseUrl = hostResolved.upstreamBaseUrl;

        const issued = issueToken({
          agentId: options.execCommand.agentId,
          provider,
          upstreamBaseUrl,
          apiKey: hostResolved.apiKey,
        });
        proxyToken = issued.token;

        const proxySocketPath = path.join(sessionTempDir, "proxy.sock");
        const proxyRelay = await startHostUnixRelay({
          socketPath: proxySocketPath,
          targetPort: options.proxyServerPort,
        });
        relays.push(proxyRelay);

        let mcpSocketPath: string | undefined;
        if (mcpPortForRelay !== undefined) {
          mcpSocketPath = path.join(sessionTempDir, "mcp.sock");
          const mcpRelay = await startHostUnixRelay({
            socketPath: mcpSocketPath,
            targetPort: mcpPortForRelay,
          });
          relays.push(mcpRelay);
        }

        const relaySpec = {
          proxySocketPath,
          proxySessionToken: proxyToken,
          agentId: options.execCommand.agentId,
          provider,
          ...(mcpSocketPath ? { mcpSocketPath } : {}),
          ...(mcpPortForRelay !== undefined ? { mcpPort: mcpPortForRelay } : {}),
          ...(mcpEndpoint ? { mcpToken: mcpEndpoint.token } : {}),
        };

        if (admission.installation.via === "executable") {
          const wrapperPath = createSandboxedExecutableWrapper({
            sessionTempDir,
            workspaceRoot,
            realCommand: admission.installation.command,
            spec: relaySpec,
            extraDeniedPaths: options.extraDeniedPaths,
          });
          effectiveInstallation = {
            ...admission.installation,
            command: wrapperPath,
          };
        } else {
          // Bundled / in-process runtime: expose ONLY the UDS relay & ar_sess_* token
          // (never the real API key) so the runtime runs its child inside MXC bubblewrap.
          extraEnv = {
            AGENT_REMOTE_PLACEMENT: "inside",
            AGENT_REMOTE_SANDBOX_TEMP_DIR: sessionTempDir,
            AGENT_REMOTE_WORKSPACE_ROOT: workspaceRoot,
            AGENT_REMOTE_PROXY_SOCKET: proxySocketPath,
            AGENT_REMOTE_PROXY_TOKEN: proxyToken,
            AGENT_REMOTE_PROXY_PROVIDER: provider,
            ...(mcpSocketPath ? { AGENT_REMOTE_MCP_SOCKET: mcpSocketPath } : {}),
            ...(mcpPortForRelay !== undefined
              ? { AGENT_REMOTE_MCP_PORT: String(mcpPortForRelay) }
              : {}),
            ...(mcpEndpoint ? { AGENT_REMOTE_MCP_TOKEN: mcpEndpoint.token } : {}),
          };
        }
      }

      const oarOptions = buildOarSessionOptions({
        cwd: workspaceRoot,
        runtime: admission.runtime,
        installation: effectiveInstallation,
        mcpEndpoint,
        tokenFileDir: sessionTempDir,
        resumeNativeSessionId: params.resumeNativeSessionId,
        env: extraEnv,
      });

      let oarSession: OarSession;
      try {
        oarSession = await admission.runtime.session(effectiveInstallation, oarOptions);
      } catch (err) {
        if (params.resumeNativeSessionId) {
          // Fallback: if runtime cannot resume nativeSessionId, open a fresh runtime session
          const freshOptions = buildOarSessionOptions({
            cwd: workspaceRoot,
            runtime: admission.runtime,
            installation: effectiveInstallation,
            mcpEndpoint,
            tokenFileDir: sessionTempDir,
            env: extraEnv,
          });
          oarSession = await admission.runtime.session(effectiveInstallation, freshOptions);
        } else {
          throw err;
        }
      }

      const managed: ActiveManagedSession = {
        sessionId: params.sessionId,
        cwd: params.sessionCwd,
        oarSession,
        unsubscribeEvents: () => {},
        unsubscribeRawEvents: () => {},
        clientMcpBridge,
        sandboxMcpServer,
        relays,
        proxyToken,
        sessionTempDir,
        clientStubDir,
        nextSeq: params.initialNextSeq,
        allowedAlwaysTools,
        activeTurnAbort: null,
        pendingUpdates: Promise.resolve(),
        disposed: false,
      };

      managed.unsubscribeEvents = oarSession.events((event) => {
        const updates = translateOarEventToAcpUpdates(event);
        for (const update of updates) {
          persistAndSendUpdate(managed, params.client, update);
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
                  : buildDefaultPermissionOptions();

              const res = await params.client.request("session/request_permission", {
                sessionId: params.sessionId,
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
                } else if (chosen === "allow_once" || chosen === "allow_always") {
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

      managedSessions.set(params.sessionId, managed);
      return managed;
    } catch (err) {
      if (clientMcpBridge) await clientMcpBridge.close().catch(() => {});
      if (sandboxMcpServer) await sandboxMcpServer.close().catch(() => {});
      for (const relay of relays) await relay.close().catch(() => {});
      if (proxyToken) revokeToken(proxyToken);
      if (sessionTempDir) fs.rmSync(sessionTempDir, { recursive: true, force: true });
      if (clientStubDir) fs.rmSync(clientStubDir, { recursive: true, force: true });
      throw err;
    }
  };

  const acpApp = createAcpAgentApp({ name: "agent-remote" })
    .onRequest("initialize", async () => {
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: {
            http: true,
          },
          sessionCapabilities: {
            list: {},
          },
        },
        agentInfo: {
          name: "agent-remote",
          version: "0.1.0",
        },
      };
    })
    .onRequest("session/new", async ({ params, client }) => {
      const sessionId = crypto.randomUUID();
      const sessionCwd = params.cwd || options.execCommand.cwd || process.cwd();

      createAcpSession(options.db, {
        id: sessionId,
        userId: options.user.id,
        agentId: options.execCommand.agentId,
        cwd: sessionCwd,
        placement: options.execCommand.placement,
      });

      try {
        const managed = await openManagedOarSession({
          sessionId,
          sessionCwd,
          client,
          initialNextSeq: 0,
        });

        updateAcpSession(options.db, sessionId, {
          nativeSessionId: managed.oarSession.id,
        });

        return { sessionId };
      } catch (err) {
        updateAcpSession(options.db, sessionId, { status: "error" });
        throw err;
      }
    })
    .onRequest("session/prompt", async ({ params, signal }) => {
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

      const promptText = extractPromptText(params.prompt);
      if (!promptText) {
        throw RequestError.invalidParams("Prompt must contain at least one text block.");
      }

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
        const run = await promptAndWait(managed.oarSession, promptText, {
          signal: turnAbort.signal,
        });

        await managed.pendingUpdates;

        const existingRow = getUserAcpSession(options.db, {
          sessionId: managed.sessionId,
          userId: options.user.id,
          agentId: options.execCommand.agentId,
        });
        updateAcpSession(options.db, managed.sessionId, {
          nativeSessionId: managed.oarSession.id,
          ...(!existingRow?.title ? { title: deriveSessionTitle(promptText) } : {}),
        });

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

        return { stopReason };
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
      await managed.oarSession.abort().catch(() => {});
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

      const historyUpdates = getAcpSessionEvents(options.db, row.id);
      for (const update of historyUpdates) {
        await client.notify("session/update", {
          sessionId: row.id,
          update,
        });
      }

      if (!managedSessions.has(row.id)) {
        const nextSeq = getNextSessionEventSeq(options.db, row.id);
        await openManagedOarSession({
          sessionId: row.id,
          sessionCwd: params.cwd || row.cwd,
          client,
          resumeNativeSessionId: row.nativeSessionId ?? undefined,
          initialNextSeq: nextSeq,
        });
      }

      return {};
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
