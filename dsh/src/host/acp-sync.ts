import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as readline from "node:readline";
import {
  ACP_ADAPTER_NAMESPACE,
  ACP_ADAPTER_PACKAGE,
  ACP_AGENT_ID_PATTERN,
  ACP_ENTRY_PREFIX,
  readCtxService,
  type AcpAdapterAgentEntry,
  type ContentBlock,
  type CordisEntryLike,
  type DshConfigEditorService,
  type DshPluginContext,
  type DshSettingsService,
  type DshSubagentsService,
  type DshSubprocessExit,
  type DshSubprocessHandle,
  type DshSubprocessService,
  type LocalServerConfig,
  type LocalServerState,
  type RemoteServerCard,
  type SubagentProvider,
  type SubagentRun,
  type SubagentRunResult,
  type SubagentStartRequest,
} from "../shared/types.ts";
import {
  formatRemoteHostAddress,
  resolveRemoteEffectivePlacement,
  sanitizeIdSlug,
} from "./remote-servers.ts";

export interface BuildManagedEntriesInput {
  binaryPath: string | null;
  localConfig: LocalServerConfig;
  localState: LocalServerState;
  localDataDir: string;
  remoteCards: RemoteServerCard[];
  getCardClientConfigPath: (serverId: string) => string;
  resolveCardHost?: (card: RemoteServerCard) => string | undefined;
}

export const ACP_CATALOG_ID_BY_AGENT_ID: Readonly<Record<string, string>> = {
  antigravity: "antigravity-acp",
  claude: "claude-acp",
  codex: "codex-acp",
  grok: "grok-build",
  pi: "pi-acp",
  opencode: "opencode",
  gemini: "gemini",
  cursor: "cursor",
  devin: "devin",
  qwen: "qwen-code",
  qoder: "qoder",
  muse: "muse-code",
  codebuddy: "codebuddy-code",
  factory: "factory-droid",
  amp: "amp-acp",
  kimi: "kimi-code",
};

/**
 * Maps an OAR runtime `agentId` to the corresponding `@zaimokuza/dsh-acp-adapter`
 * `assets/registry/registry.json` `catalogId` for icon/branding resolution.
 */
export function resolveAcpCatalogId(agentId: string): string | undefined {
  return ACP_CATALOG_ID_BY_AGENT_ID[agentId.trim().toLowerCase()];
}

export function formatAcpEntryId(...parts: string[]): string {
  const joined = [ACP_ENTRY_PREFIX.replace(/-+$/, ""), ...parts.map(sanitizeIdSlug)]
    .filter((p) => p.length > 0)
    .join("-")
    .replace(/-+/g, "-")
    .replace(/-+$/g, "");
  if (!ACP_AGENT_ID_PATTERN.test(joined)) {
    throw new Error(`Invalid ACP entry ID "${joined}"`);
  }
  return joined;
}

export function buildManagedAcpEntries(
  input: BuildManagedEntriesInput,
): Record<string, AcpAdapterAgentEntry> {
  const entries: Record<string, AcpAdapterAgentEntry> = {};
  const {
    binaryPath,
    localConfig,
    localState,
    localDataDir,
    remoteCards,
    getCardClientConfigPath,
    resolveCardHost,
  } = input;

  if (!binaryPath) {
    return entries;
  }

  // 1. Local sandboxed runtime entries: ar-local-<agentId>
  if (localConfig.exposeLocalRuntime) {
    for (const agent of localState.agents) {
      if (agent.installed === false || agent.id === "dsh") continue;
      const supportsInside =
        localState.sandboxAvailable && agent.agentPlacement.includes("inside");
      const placement =
        localConfig.preferSandboxPlacement && supportsInside ? "inside" : "outside";
      const entryId = formatAcpEntryId("local", agent.id);
      const catalogId = resolveAcpCatalogId(agent.id);
      // Set `catalogId` for DSH registry icon resolution; NEVER set `runtime`
      // (setting `runtime` triggers single-profile-per-runtime collision in dsh-acp-adapter).
      entries[entryId] = {
        name: `${agent.name} (Local)`,
        command: binaryPath,
        args: [
          "local",
          "--agent",
          agent.id,
          "--tools",
          localConfig.localTools,
          "--placement",
          placement,
          "--data-dir",
          localDataDir,
        ],
        env: {},
        ...(catalogId ? { catalogId } : {}),
      };
    }
  }

  // 2. Remote server entries: ar-<serverId>-<agentId>
  for (const card of remoteCards) {
    if (!card.enabled || card.fingerprintMismatch) continue;
    const resolvedHost = resolveCardHost?.(card);
    if (card.transport === "dsh-remote-p2p" && !resolvedHost) continue;
    const hostAddr = resolvedHost ?? formatRemoteHostAddress(card.host, card.port);
    const clientConfigPath = getCardClientConfigPath(card.id);
    for (const agent of card.agents) {
      const placement = resolveRemoteEffectivePlacement(card, agent);
      const entryId = formatAcpEntryId(card.id, agent.id);
      const args = [
        "connect",
        "--host",
        hostAddr,
        "--user",
        card.username,
        "--agent",
        agent.id,
        "--tools",
        "client",
        "--placement",
        placement,
      ];

      if (card.authMode === "identity" && card.identityPath) {
        args.push("--identity", card.identityPath);
      }

      // Per-card 0600 client config holds resolved credentials & locked TOFU fingerprint.
      // Zero plaintext passwords and zero unexpanded placeholders in settings/YAML/argv.
      // Set `catalogId` for DSH registry icon resolution; NEVER set `runtime`.
      const catalogId = resolveAcpCatalogId(agent.id);
      entries[entryId] = {
        name: `${agent.name} (${card.name})`,
        command: binaryPath,
        args,
        env: {
          AGENT_REMOTE_CONFIG: clientConfigPath,
        },
        ...(catalogId ? { catalogId } : {}),
      };
    }
  }

  return entries;
}

function isAcpAdapterEntry(entry: CordisEntryLike): boolean {
  if (entry.options?.disabled) return false;
  return (
    entry.options?.name === ACP_ADAPTER_PACKAGE ||
    entry.options?.id === ACP_ADAPTER_NAMESPACE ||
    entry.id === ACP_ADAPTER_NAMESPACE
  );
}

export function findAcpAdapterConfigEntry(ctx: DshPluginContext): CordisEntryLike | undefined {
  const configEditor = readCtxService<DshConfigEditorService>(ctx, "configEditor");
  const fromConfigEditor = configEditor?.entries?.();
  if (fromConfigEditor) {
    for (const entry of fromConfigEditor) {
      if (isAcpAdapterEntry(entry)) return entry;
    }
  }
  return undefined;
}

export function detectAcpAdapterInstalled(ctx: DshPluginContext): boolean {
  if (findAcpAdapterConfigEntry(ctx)) {
    return true;
  }

  const loader = readCtxService<NonNullable<DshPluginContext["loader"]>>(ctx, "loader");
  const root = readCtxService<NonNullable<DshPluginContext["root"]>>(ctx, "root");
  const loaderEntries = loader?.entries?.() ?? root?.loader?.entries?.();
  if (loaderEntries) {
    for (const entry of loaderEntries) {
      if (isAcpAdapterEntry(entry)) return true;
    }
  }

  if (ctx.get?.("dshAcp") !== undefined) {
    return true;
  }

  // Unit-test convenience fallback
  const plugins = readCtxService<NonNullable<DshPluginContext["plugins"]>>(ctx, "plugins");
  if (plugins?.has) {
    if (
      plugins.has(ACP_ADAPTER_PACKAGE) ||
      plugins.has(ACP_ADAPTER_NAMESPACE)
    ) {
      return true;
    }
  }
  if (plugins?.list) {
    for (const item of plugins.list()) {
      const name = typeof item === "string" ? item : item?.name;
      if (name === ACP_ADAPTER_PACKAGE || name === ACP_ADAPTER_NAMESPACE) {
        return true;
      }
    }
  }
  return false;
}

function mergeManagedAgents(
  existingAgentsRaw: unknown,
  entries: Record<string, AcpAdapterAgentEntry>,
  previous: Record<string, AcpAdapterAgentEntry>,
): Record<string, unknown> {
  const existingAgents: Record<string, unknown> =
    existingAgentsRaw &&
    typeof existingAgentsRaw === "object" &&
    !Array.isArray(existingAgentsRaw)
      ? (existingAgentsRaw as Record<string, unknown>)
      : {};

  const nextAgents: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(existingAgents)) {
    const { command, args } = (value ?? {}) as Partial<AcpAdapterAgentEntry>;
    const managed = key.startsWith(ACP_ENTRY_PREFIX) &&
      typeof command === "string" &&
      (previous[key]?.command === command || /(?:^|[\\/])agent-remote(?:\.exe)?$/i.test(command)) &&
      Array.isArray(args) && (args[0] === "local" || args[0] === "connect");
    if (!managed) {
      nextAgents[key] = value;
    }
  }
  for (const [key, entry] of Object.entries(entries)) {
    // Local runtimes remain available as subagents, never as adapter profiles.
    // Match the command mode because remote server IDs can also start with "local".
    if (entry.args[0] !== "connect" || Object.hasOwn(nextAgents, key)) continue;
    if (!key.startsWith(ACP_ENTRY_PREFIX) || !ACP_AGENT_ID_PATTERN.test(key)) {
      continue;
    }
    nextAgents[key] = {
      name: entry.name,
      command: entry.command,
      args: [...entry.args],
      env: { ...entry.env },
      ...(entry.catalogId ? { catalogId: entry.catalogId } : {}),
    };
  }
  return nextAgents;
}

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function extractPromptTextBlocks(
  prompt: SubagentStartRequest["prompt"],
): Array<{ type: "text"; text: string }> {
  if (typeof prompt === "string") {
    return [{ type: "text", text: prompt }];
  }
  const blocks: Array<{ type: "text"; text: string }> = [];
  for (const block of prompt) {
    if (block && block.type === "text" && typeof block.text === "string") {
      blocks.push({ type: "text", text: block.text });
    }
  }
  return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}

function toOutputBlocks(text: string): ContentBlock[] {
  return text.length > 0 ? [{ type: "text", text }] : [];
}

function spawnFallbackSubprocess(
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): DshSubprocessHandle {
  const [command, ...args] = argv;
  if (!command) {
    throw new Error("Subprocess argv must not be empty");
  }
  const child = nodeSpawn(command, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const done = new Promise<DshSubprocessExit>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (exitCode, signal) => {
      resolve({
        exitCode: exitCode ?? null,
        signal: signal ?? null,
      });
    });
  });

  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    done,
    terminate() {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
    },
  };
}

// The adapter exports its policy service separately and does not mount it.
// Resolve the optional package from the active profile, including after hot install.
async function ensureAcpPolicy(ctx: DshPluginContext): Promise<void> {
  if (!ctx.plugin || readCtxService(ctx, "acpPermissionPolicy")) return;
  try {
    const profile = readCtxService<{ dir?: string }>(ctx, "profileContext");
    const base = profile?.dir ? resolve(profile.dir, "package.json") : import.meta.url;
    const file = createRequire(base).resolve(ACP_ADAPTER_PACKAGE + "/permission-policy");
    const policy = await import(pathToFileURL(file).href);
    if (!readCtxService(ctx, "acpPermissionPolicy")) await ctx.plugin(policy.default);
  } catch (error) {
    ctx.logger?.warn?.("[dsh-agent-share] ACP policy unavailable, retaining native approvals", error);
  }
}

interface WorkspacePermission {
  toolCall?: { toolCallId?: string; name?: string };
  options?: { kind?: string; optionId?: string }[];
}

interface BinaryPolicyRequest {
  agent?: {
    session?: object;
    model?: { current(): { provider?: string } | undefined };
  };
  params?: WorkspacePermission;
  signal?: AbortSignal;
  dshTool?: unknown;
}

// Match only the gateway's workspace permission envelope, never native agent
// approvals, DSH team tools or requests to change future permission settings.
function fullAccessWorkspace(
  ctx: DshPluginContext,
  session: object | undefined,
  params: WorkspacePermission | undefined,
): boolean {
  const call = params?.toolCall;
  const options = params?.options;
  if (!session || typeof call?.toolCallId !== "string" || !call.toolCallId.startsWith("perm_") ||
      !["Bash", "Write", "Edit"].includes(call.name ?? "") ||
      !Array.isArray(options) || options.length !== 2 ||
      !options.some(o => o?.kind === "allow_once" && o.optionId === "allow_once") ||
      !options.some(o => o?.kind === "reject_once" && o.optionId === "reject_once")) return false;

  // Never cache the decision. The user can change presets during a turn.
  const presets = readCtxService<{ current(session: object): string }>(ctx, "permissionPresets");
  return presets?.current(session) === "danger-full-access";
}

/** Subagents use the active parent session's policy and approval UI. */
export async function requestSubagentApproval(
  ctx: DshPluginContext,
  parent: SubagentStartRequest["parent"],
  params: Record<string, unknown> | undefined,
  signal: AbortSignal,
) {
  const cancel = { outcome: "cancelled" };
  const call = params?.toolCall as { name?: string; title?: string; rawInput?: unknown } | undefined;
  if (!parent || signal.aborted || !call || !Array.isArray(params?.options)) return cancel;
  const once = params.options.filter(o => o?.kind === "allow_once");
  if (once.length !== 1 || typeof once[0].optionId !== "string") return cancel;
  try {
    if (fullAccessWorkspace(ctx, parent.session, params)) {
      return { outcome: "selected", optionId: once[0].optionId };
    }
    const approval = readCtxService<{ request(input: Record<string, unknown>): Promise<string> }>(ctx, "approval");
    if (!approval) return cancel;
    const input = call.rawInput as { command?: unknown } | undefined;
    const decision = await approval.request({
      agent: parent,
      toolName: call.name || call.title || "ACP",
      reason: [call.title, JSON.stringify(input)].filter(Boolean).join("\n"),
      toolArgs: input,
      ...(typeof input?.command === "string" ? { commandLine: input.command } : {}),
      signal,
    });
    if (signal.aborted) return cancel;
    const option = decision === "allowed-once" ? once[0]
      : decision === "rejected" ? params.options.find(o => o?.kind === "reject_once") : undefined;
    return typeof option?.optionId === "string"
      ? { outcome: "selected", optionId: option.optionId } : cancel;
  } catch {
    return cancel;
  }
}

function createAcpSubagentProvider(
  ctx: DshPluginContext,
  entryId: string,
  entry: AcpAdapterAgentEntry,
): SubagentProvider {
  return {
    name: entryId,
    capabilities: {
      outputSchema: false,
      depthLimit: false,
      toolFilter: false,
      persona: false,
    },
    inheritsParentContext: false,
    async start(request: SubagentStartRequest): Promise<SubagentRun> {
      const runId = `ar-run-${randomUUID()}`;
      const cwd =
        request.cwd ??
        request.parent?.session?.header?.cwd ??
        process.cwd();

      const spawnEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...entry.env,
      };
      const argv = [entry.command, ...entry.args];

      const subprocessSvc = readCtxService<DshSubprocessService>(ctx, "subprocess");
      const handle: DshSubprocessHandle = subprocessSvc?.spawn
        ? subprocessSvc.spawn({
            argv,
            cwd,
            env: spawnEnv,
            stdio: { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
            graceMs: 3_000,
          })
        : spawnFallbackSubprocess(argv, cwd, spawnEnv);

      let disposed = false;
      let aborted = Boolean(request.signal?.aborted);
      let nextId = 1;
      const chunks: string[] = [];
      const stderrChunks: string[] = [];
      const pending = new Map<
        number,
        { resolve: (res: Record<string, unknown>) => void; reject: (err: Error) => void }
      >();

      const approvalLifetime = new AbortController();
      let activeSessionId: string | undefined;
      const killChild = async (): Promise<void> => {
        if (disposed) return;
        disposed = true;
        approvalLifetime.abort();
        try {
          handle.stdin?.end();
        } catch {
          // Ignore
        }
        try {
          handle.terminate();
        } catch {
          // Ignore
        }
      };

      const onAbort = () => {
        aborted = true;
        void killChild();
        for (const [, waiter] of pending) {
          waiter.reject(new Error("Subagent run aborted"));
        }
        pending.clear();
      };

      if (request.signal) {
        if (request.signal.aborted) {
          onAbort();
        } else {
          request.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      const sendRaw = (msg: JsonRpcMessage) => {
        handle.stdin?.write(`${JSON.stringify(msg)}\n`);
      };

      if (handle.stdout) {
        const rl = readline.createInterface({
          input: handle.stdout,
          crlfDelay: Infinity,
        });
        rl.on("line", (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          let msg: JsonRpcMessage;
          try {
            msg = JSON.parse(trimmed) as JsonRpcMessage;
          } catch {
            return;
          }

          if (msg.method && msg.id !== undefined) {
            if (msg.method === "session/request_permission") {
              const params = activeSessionId && msg.params?.sessionId === activeSessionId
                ? msg.params : undefined;
              void requestSubagentApproval(ctx, request.parent, params, approvalLifetime.signal)
                .then(outcome => {
                  if (!disposed) sendRaw({ jsonrpc: "2.0", id: msg.id, result: { outcome } });
                });
            }
            return;
          }

          if (msg.method === "session/update" && msg.params) {
            const update = msg.params.update as
              | { sessionUpdate?: string; content?: { type?: string; text?: string } }
              | undefined;
            if (
              update?.sessionUpdate === "agent_message_chunk" &&
              update.content?.type === "text" &&
              typeof update.content.text === "string"
            ) {
              chunks.push(update.content.text);
            }
            return;
          }

          if (typeof msg.id === "number") {
            const waiter = pending.get(msg.id);
            if (waiter) {
              pending.delete(msg.id);
              if (msg.error) {
                waiter.reject(new Error(`ACP error ${msg.error.code}: ${msg.error.message}`));
              } else {
                waiter.resolve(msg.result ?? {});
              }
            }
          }
        });
      }

      handle.stderr?.on("data", (chunk: Buffer | string) => {
        stderrChunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      });

      void handle.done.catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        for (const [, waiter] of pending) {
          waiter.reject(error);
        }
        pending.clear();
      });

      const rpcRequest = (
        method: string,
        params: Record<string, unknown>,
      ): Promise<Record<string, unknown>> => {
        if (aborted) {
          return Promise.reject(new Error("Subagent run aborted"));
        }
        const id = nextId++;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          sendRaw({ jsonrpc: "2.0", id, method, params });
        });
      };

      const result: Promise<SubagentRunResult> = (async () => {
        try {
          await rpcRequest("initialize", {
            protocolVersion: 1,
            clientInfo: { name: "dsh-agent-share", version: "0.1.1" },
            clientCapabilities: {},
          });
          const newSessionRes = await rpcRequest("session/new", {
            cwd,
            mcpServers: [],
          });
          const sessionId = String(newSessionRes.sessionId ?? "");
          activeSessionId = sessionId;
          const promptRes = await rpcRequest("session/prompt", {
            sessionId,
            prompt: extractPromptTextBlocks(request.prompt),
          });

          const rawStop = String(promptRes.stopReason ?? "end_turn");
          const stopReason: SubagentRunResult["stopReason"] =
            aborted || rawStop === "cancelled"
              ? "aborted"
              : rawStop === "end_turn"
                ? "completed"
                : "error";

          return {
            stopReason,
            output: toOutputBlocks(chunks.join("")),
          };
        } catch (err) {
          if (aborted) {
            return {
              stopReason: "aborted",
              output: toOutputBlocks(chunks.join("")),
            };
          }
          const detail = stderrChunks.join("").trim();
          const baseMsg = err instanceof Error ? err.message : String(err);
          return {
            stopReason: "error",
            output: toOutputBlocks(chunks.join("")),
            error: detail ? `${baseMsg} (${detail})` : baseMsg,
          };
        } finally {
          request.signal?.removeEventListener("abort", onAbort);
          await killChild();
        }
      })();

      return {
        id: runId,
        localAgent: undefined,
        result,
        dispose: killChild,
      };
    },
  };
}

export interface AcpSyncResult {
  syncedEntryIds: string[];
  acpAdapterInstalled: boolean;
}

export class AcpAdapterSynchronizer {
  private readonly ctx: DshPluginContext;
  private currentEntries: Record<string, AcpAdapterAgentEntry> = {};
  private subagentDisposers: Array<() => void> = [];

  private readonly offPolicy: (() => void) | void;

  constructor(ctx: DshPluginContext) {
    this.ctx = ctx;
    this.offPolicy = ctx.on?.("dsh-acp/binary-permission-policy", async (raw, next) => {
      const request = raw as BinaryPolicyRequest;
      const provider = request.agent?.model?.current()?.provider;
      const entry = provider?.startsWith("acp-ar-") ? provider.slice(4) : undefined;
      if (!this.cleanup && entry && Object.hasOwn(this.currentEntries, entry) &&
          !request.dshTool && fullAccessWorkspace(ctx, request.agent?.session, request.params)) {
        return request.signal?.aborted ? "cancelled" : "allow-once";
      }
      return (next as () => Promise<unknown>)();
    });
  }

  getSyncedEntryIds(): string[] {
    return Object.keys(this.currentEntries);
  }

  getEntries(): Record<string, AcpAdapterAgentEntry> {
    return { ...this.currentEntries };
  }

  private pending: Promise<void> | undefined;
  private cleanup: Promise<void> | undefined;

  sync(entries: Record<string, AcpAdapterAgentEntry>): Promise<AcpSyncResult> {
    if (this.cleanup) {
      return this.cleanup.then(() => ({ syncedEntryIds: [], acpAdapterInstalled: false }));
    }
    const write = this.pending
      ? this.pending.then(() => this.apply(entries))
      : this.apply(entries);
    this.pending = write.then(() => {}, () => {});
    return write;
  }

  private async apply(entries: Record<string, AcpAdapterAgentEntry>): Promise<AcpSyncResult> {
    if (Object.keys(entries).length && detectAcpAdapterInstalled(this.ctx)) {
      await ensureAcpPolicy(this.ctx);
    }
    const previous = this.currentEntries;
    this.currentEntries = { ...entries };

    // 1. Primary path: hot-sync via ctx.configEditor.edit(acpEntry, ...)
    const configEditor = readCtxService<DshConfigEditorService>(this.ctx, "configEditor");
    const settingsSvc = readCtxService<DshSettingsService>(this.ctx, "settings");
    const acpEntry = findAcpAdapterConfigEntry(this.ctx);
    if (acpEntry && typeof configEditor?.edit === "function") {
      await configEditor.edit<Record<string, unknown>>(acpEntry, (current) => {
        const base = current && typeof current === "object" ? { ...current } : {};
        return {
          ...base,
          agents: mergeManagedAgents(base.agents, entries, previous),
        };
      });
      try {
        settingsSvc?.describe?.();
      } catch {
        // Best effort live settings broadcast
      }
    } else if (typeof settingsSvc?.get === "function" && detectAcpAdapterInstalled(this.ctx)) {
      // Older profiles expose namespace reads. Current DSH may only expose settings scopes.
      const existingRaw = await settingsSvc.get<Record<string, unknown>>(
        ACP_ADAPTER_NAMESPACE,
      );
      const existing: Record<string, unknown> =
        existingRaw && typeof existingRaw === "object" ? { ...existingRaw } : {};
      const nextValue = {
        ...existing,
        agents: mergeManagedAgents(existing.agents, entries, previous),
      };

      if (typeof settingsSvc.replace === "function") {
        await settingsSvc.replace(ACP_ADAPTER_NAMESPACE, nextValue);
      } else if (typeof settingsSvc.update === "function") {
        await settingsSvc.update(ACP_ADAPTER_NAMESPACE, nextValue);
      } else if (typeof settingsSvc.set === "function") {
        await settingsSvc.set(ACP_ADAPTER_NAMESPACE, nextValue);
      }
    }

    // 2. Fallback path B: register one real SubagentProvider per ar-* entry
    if (!this.cleanup) this.syncSubagentProviders();

    return {
      syncedEntryIds: Object.keys(this.currentEntries),
      acpAdapterInstalled: detectAcpAdapterInstalled(this.ctx),
    };
  }

  private syncSubagentProviders(): void {
    const subagentsSvc = readCtxService<DshSubagentsService>(this.ctx, "subagents");
    if (!subagentsSvc) {
      return;
    }

    this.disposeSubagents();

    for (const [entryId, entry] of Object.entries(this.currentEntries)) {
      const provider = createAcpSubagentProvider(this.ctx, entryId, entry);
      try {
        const disposer = subagentsSvc.registerProvider(provider);
        if (typeof disposer === "function") {
          this.subagentDisposers.push(disposer);
        } else if (typeof subagentsSvc.unregisterProvider === "function") {
          this.subagentDisposers.push(() => subagentsSvc.unregisterProvider?.(entryId));
        }
      } catch {
        // Best effort optional/duplicate subagent provider registration
      }
    }
  }

  private disposeSubagents(): void {
    while (this.subagentDisposers.length > 0) {
      const dispose = this.subagentDisposers.pop()!;
      try {
        dispose();
      } catch {
        // Ignore
      }
    }
  }

  dispose(): Promise<void> {
    if (this.cleanup) return this.cleanup;
    this.offPolicy?.();
    this.disposeSubagents();
    // Flush the empty set after any outstanding adapter edit, including on hot disable.
    this.cleanup = Promise.resolve(this.pending)
      .then(() => this.apply({}))
      .then(() => {})
      .catch((error) => {
        this.ctx.logger?.warn?.("[dsh-agent-share] ACP cleanup failed", error);
      });
    return this.cleanup;
  }
}
