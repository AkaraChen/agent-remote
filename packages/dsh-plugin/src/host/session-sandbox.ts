import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { z } from "zod";
import {
  readCtxService,
  type DshAgentLike,
  type DshAgentsService,
  type DshCommandsService,
  type DshPluginContext,
  type DshSystemPromptService,
  type DshToolDefinition,
  type DshWorkingDirectoryService,
  type SandboxCapabilitiesSummary,
  type SandboxNetworkMode,
  type SessionSandboxAuditEvent,
  type SessionSandboxAuditStatus,
  type SessionSandboxState,
  type UpdateSessionSandboxInput,
} from "../shared/types.ts";

export const HOST_UNSANDBOXED_TOOLS = [
  "bash",
  "pwsh",
  "read",
  "read_image",
  "write",
  "edit",
  "apply_patch",
  "str_replace_editor",
  "glob",
  "grep",
  "job_output",
  "job_list",
  "job_kill",
  "terminal_open",
  "terminal_send",
  "terminal_read",
  "terminal_signal",
  "terminal_close",
  "terminal_list",
  "load_workspace_dependencies",
] as const;

const HOST_UNSANDBOXED_TOOLS_SET = new Set<string>(HOST_UNSANDBOXED_TOOLS);

export const SANDBOX_TOOL_NAMES = [
  "sandbox_bash",
  "sandbox_read",
  "sandbox_write",
  "sandbox_edit",
  "sandbox_glob",
  "sandbox_grep",
] as const;

const MAX_AUDIT_EVENTS = 50;
const WORKER_READY_TIMEOUT_MS = 10_000;
const DENY_REASON = "Session sandbox is active; use sandbox_* tools instead.";

export interface SandboxWorkerCallResult {
  text: string;
  isError?: boolean;
}

export interface SandboxWorkerHandle {
  readonly backend: string | null;
  readonly status: "starting" | "running" | "error" | "closed";
  call(
    tool: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<SandboxWorkerCallResult>;
  dispose(): Promise<void> | void;
}

export interface SandboxWorkerSpawnSpec {
  sessionId: string;
  workspacePath: string;
  networkMode: SandboxNetworkMode;
  denyPaths: string[];
  ensureBinary: () => Promise<string>;
}

export type SandboxWorkerFactory = (
  spec: SandboxWorkerSpawnSpec,
) => Promise<SandboxWorkerHandle> | SandboxWorkerHandle;

interface PersistedSessionSandboxEntry {
  enabled: boolean;
  networkMode: SandboxNetworkMode;
}

interface SessionRuntimeRecord {
  enabled: boolean;
  networkMode: SandboxNetworkMode;
  hasExplicitNetworkMode: boolean;
  workspacePath: string | null;
  worker: SandboxWorkerHandle | null;
  workerNetworkMode: SandboxNetworkMode | null;
  workerWorkspacePath: string | null;
  workerStatus: "idle" | "starting" | "running" | "error";
  workerError: string | null;
  backend: string | null;
  auditEvents: SessionSandboxAuditEvent[];
  updatedAt: string;
}

const SandboxToolOutputSchema = z.object({
  text: z.string(),
  isError: z.boolean().optional(),
});

const SandboxBashParamsSchema = z.object({
  command: z.string().min(1).describe("Shell command to execute inside the MXC sandbox"),
  cwd: z.string().optional().describe("Working directory relative to workspace root"),
  timeoutMs: z
    .number()
    .int()
    .min(100)
    .max(300_000)
    .optional()
    .describe("Execution timeout in milliseconds (default 30000)"),
});

const SandboxReadParamsSchema = z.object({
  path: z.string().min(1).describe("File path relative to workspace root"),
  offset: z.number().int().min(1).optional().describe("1-based starting line number"),
  limit: z.number().int().min(1).max(2000).optional().describe("Maximum number of lines"),
});

const SandboxWriteParamsSchema = z.object({
  path: z.string().min(1).describe("File path relative to workspace root"),
  content: z.string().describe("Full UTF-8 file contents to write"),
});

const SandboxEditParamsSchema = z.object({
  path: z.string().min(1).describe("File path relative to workspace root"),
  oldString: z.string().min(1).describe("Exact substring to replace"),
  newString: z.string().describe("Replacement substring"),
  replaceAll: z.boolean().optional().describe("Replace all occurrences when true"),
});

const SandboxGlobParamsSchema = z.object({
  pattern: z.string().min(1).describe("Glob pattern to match files"),
  path: z.string().optional().describe("Optional subdirectory relative to workspace root"),
  ignore: z.array(z.string()).optional().describe("Glob patterns to ignore"),
  limit: z.number().int().min(1).max(2000).optional().describe("Maximum paths to return"),
});

const SandboxGrepParamsSchema = z.object({
  pattern: z.string().min(1).describe("Regular expression pattern to search"),
  path: z.string().optional().describe("Optional file or directory relative to workspace root"),
  glob: z.string().optional().describe("Optional file glob filter"),
  caseInsensitive: z.boolean().optional().describe("Case-insensitive search"),
  outputMode: z.enum(["files_with_matches", "content", "count"]).optional(),
  limit: z.number().int().min(1).max(2000).optional().describe("Maximum output lines"),
});

export function getSessionSandboxesFilePath(dshHome: string): string {
  return path.join(dshHome, "agent-remote", "session-sandboxes.json");
}

function readPersistedSessionSandboxes(
  filePath: string,
): Record<string, PersistedSessionSandboxEntry> {
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, PersistedSessionSandboxEntry> = {};
    for (const [sessionId, val] of Object.entries(parsed)) {
      if (!val || typeof val !== "object") continue;
      const obj = val as Record<string, unknown>;
      const networkMode: SandboxNetworkMode =
        obj.networkMode === "public-only" ? "public-only" : "none";
      out[sessionId] = {
        enabled: Boolean(obj.enabled),
        networkMode,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writePersistedSessionSandboxes(
  filePath: string,
  entries: Record<string, PersistedSessionSandboxEntry>,
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best effort
    }
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(entries, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (process.platform !== "win32") {
    fs.chmodSync(tmpPath, 0o600);
  }
  fs.renameSync(tmpPath, filePath);
}

function extractWorkerResultText(msg: Record<string, unknown>): SandboxWorkerCallResult {
  const isError = Boolean(msg.isError || msg.ok === false || typeof msg.error === "string");
  if (typeof msg.error === "string" && msg.error.length > 0) {
    return { text: msg.error, isError: true };
  }
  if (typeof msg.text === "string") {
    return { text: msg.text, isError };
  }
  if (Array.isArray(msg.content)) {
    const parts: string[] = [];
    for (const block of msg.content) {
      if (
        block &&
        typeof block === "object" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        parts.push((block as { text: string }).text);
      }
    }
    return { text: parts.join("\n"), isError };
  }
  if (typeof msg.output === "string") {
    return { text: msg.output, isError };
  }
  if (msg.result && typeof msg.result === "object") {
    return extractWorkerResultText(msg.result as Record<string, unknown>);
  }
  return { text: "", isError };
}

/**
 * Default persistent NDJSON sandbox worker client.
 * Spawns `agent-remote __sandbox-worker --workspace <cwd> --network <mode> --deny-path ...`
 * and speaks single-line NDJSON (`ready`, `call`, `result`, `abort`).
 */
export async function spawnNdjsonSandboxWorker(
  spec: SandboxWorkerSpawnSpec,
): Promise<SandboxWorkerHandle> {
  const binaryPath = await spec.ensureBinary();
  const args = [
    "__sandbox-worker",
    "--workspace",
    spec.workspacePath,
    "--network",
    spec.networkMode,
  ];
  for (const denyPath of spec.denyPaths) {
    args.push("--deny-path", denyPath);
  }

  const child: ChildProcess = spawn(binaryPath, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
  });

  let status: "starting" | "running" | "error" | "closed" = "starting";
  let backend: string | null = null;
  let recentStderr = "";

  const pending = new Map<
    string,
    {
      resolve: (result: SandboxWorkerCallResult) => void;
      reject: (err: Error) => void;
    }
  >();

  let readyResolve: (() => void) | null = null;
  let readyReject: ((err: Error) => void) | null = null;
  const readyPromise = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  const readyTimer = setTimeout(() => {
    if (status === "starting") {
      status = "error";
      readyReject?.(
        new Error(
          `Sandbox worker timed out waiting for ready handshake${recentStderr ? `: ${recentStderr.trim()}` : ""}`,
        ),
      );
    }
  }, WORKER_READY_TIMEOUT_MS);
  readyTimer.unref?.();

  const rejectAllPending = (err: Error) => {
    for (const [, waiter] of pending) {
      waiter.reject(err);
    }
    pending.clear();
  };

  if (child.stdout) {
    const rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === "ready") {
        clearTimeout(readyTimer);
        status = "running";
        if (typeof msg.backend === "string" && msg.backend.trim()) {
          backend = msg.backend.trim();
        }
        readyResolve?.();
        return;
      }

      if (msg.type === "result" && typeof msg.id === "string") {
        const waiter = pending.get(msg.id);
        if (waiter) {
          pending.delete(msg.id);
          waiter.resolve(extractWorkerResultText(msg));
        }
      }
    });
  }

  child.stderr?.on("data", (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    recentStderr = (recentStderr + text).slice(-1024);
  });

  child.once("error", (err) => {
    clearTimeout(readyTimer);
    status = "error";
    readyReject?.(err);
    rejectAllPending(err);
  });

  child.once("exit", (code, signal) => {
    clearTimeout(readyTimer);
    const wasClosed = status === "closed";
    status = wasClosed ? "closed" : "error";
    const err = new Error(
      `Sandbox worker exited (code=${code}, signal=${signal})${recentStderr ? `: ${recentStderr.trim()}` : ""}`,
    );
    if (!wasClosed) {
      readyReject?.(err);
    }
    rejectAllPending(err);
  });

  await readyPromise;

  const sendLine = (payload: Record<string, unknown>) => {
    if (!child.stdin || child.stdin.destroyed) {
      throw new Error("Sandbox worker stdin is closed");
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  return {
    get backend() {
      return backend;
    },
    get status() {
      return status;
    },
    async call(
      tool: string,
      input: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<SandboxWorkerCallResult> {
      if (status !== "running") {
        throw new Error(`Sandbox worker is not running (status=${status})`);
      }
      if (signal?.aborted) {
        return { text: "Tool call aborted", isError: true };
      }

      const id = randomUUID();
      return await new Promise<SandboxWorkerCallResult>((resolve, reject) => {
        const onAbort = () => {
          pending.delete(id);
          try {
            sendLine({ type: "abort", id });
          } catch {
            // Ignore write errors during abort
          }
          resolve({ text: "Tool call aborted", isError: true });
        };

        if (signal) {
          signal.addEventListener("abort", onAbort, { once: true });
        }

        pending.set(id, {
          resolve: (res) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(res);
          },
          reject: (err) => {
            signal?.removeEventListener("abort", onAbort);
            reject(err);
          },
        });

        try {
          sendLine({ type: "call", id, tool, input });
        } catch (err) {
          pending.delete(id);
          signal?.removeEventListener("abort", onAbort);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },
    async dispose(): Promise<void> {
      if (status === "closed") return;
      status = "closed";
      clearTimeout(readyTimer);
      try {
        child.stdin?.end();
      } catch {
        // Ignore
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore
            }
            resolve();
          }, 2_000);
          timer.unref?.();
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

function summarizeToolCall(tool: string, input: Record<string, unknown>): string {
  switch (tool) {
    case "sandbox_bash":
      return typeof input.command === "string"
        ? input.command.slice(0, 120)
        : "bash command";
    case "sandbox_read":
    case "sandbox_write":
    case "sandbox_edit":
      return typeof input.path === "string" ? input.path : tool;
    case "sandbox_glob":
    case "sandbox_grep":
      return typeof input.pattern === "string"
        ? `${input.pattern}${typeof input.path === "string" ? ` (${input.path})` : ""}`
        : tool;
    default:
      return tool;
  }
}

function extractBackendName(caps: SandboxCapabilitiesSummary): string | null {
  const first = caps.backends?.find((b) => b.backend && b.backend !== "unknown");
  if (first) return first.backend;
  if (caps.canEnforceNoneNetwork) {
    return process.platform === "darwin" ? "seatbelt" : "bubblewrap";
  }
  return null;
}

export interface SessionSandboxControllerOptions {
  ctx: DshPluginContext;
  dshHome: string;
  ensureBinary: () => Promise<string>;
  getCapabilities: () => SandboxCapabilitiesSummary;
  workerFactory?: SandboxWorkerFactory;
}

export class SessionSandboxController {
  private readonly ctx: DshPluginContext;
  private readonly dshHome: string;
  private readonly filePath: string;
  private readonly ensureBinary: () => Promise<string>;
  private readonly getCapabilities: () => SandboxCapabilitiesSummary;
  private readonly workerFactory: SandboxWorkerFactory;

  private readonly sessions = new Map<string, SessionRuntimeRecord>();
  private readonly agentsBySession = new Map<string, Set<DshAgentLike>>();
  private readonly agentDisposers = new Map<DshAgentLike, Array<() => void>>();
  private readonly globalDisposers: Array<() => void> = [];
  private disposed = false;

  constructor(options: SessionSandboxControllerOptions) {
    this.ctx = options.ctx;
    this.dshHome = options.dshHome;
    this.filePath = getSessionSandboxesFilePath(options.dshHome);
    this.ensureBinary = options.ensureBinary;
    this.getCapabilities = options.getCapabilities;
    this.workerFactory = options.workerFactory ?? spawnNdjsonSandboxWorker;

    const persisted = readPersistedSessionSandboxes(this.filePath);
    for (const [sessionId, entry] of Object.entries(persisted)) {
      this.sessions.set(sessionId, {
        enabled: entry.enabled,
        networkMode: entry.networkMode,
        hasExplicitNetworkMode: true,
        workspacePath: null,
        worker: null,
        workerNetworkMode: null,
        workerWorkspacePath: null,
        workerStatus: "idle",
        workerError: null,
        backend: null,
        auditEvents: [],
        updatedAt: new Date().toISOString(),
      });
    }
  }

  getPersistenceFilePath(): string {
    return this.filePath;
  }

  init(): void {
    // 1. Hook future agents via `agent/created`
    if (typeof this.ctx.on === "function") {
      const off = this.ctx.on("agent/created", (payload: unknown) => {
        const agent = this.extractAgentFromPayload(payload);
        if (agent) {
          this.trackAgent(agent);
        }
      });
      if (typeof off === "function") {
        this.globalDisposers.push(off);
      }
    }

    // 2. Scan already-created agents
    const agentsSvc = readCtxService<DshAgentsService>(this.ctx, "agents");
    const existingAgents = agentsSvc?.list?.() ?? [];
    for (const agent of existingAgents) {
      if (agent && agent.session?.id) {
        this.trackAgent(agent);
      }
    }

    // 3. Register `/sandbox` slash command
    const commandsSvc = readCtxService<DshCommandsService>(this.ctx, "commands");
    if (commandsSvc?.register) {
      const offCmd = commandsSvc.register({
        name: "sandbox",
        description:
          "Toggle or configure session MXC sandbox (/sandbox [on|off|public-only|none|status])",
        execute: async (rawArgs: unknown, cmdCtx?: unknown) =>
          await this.handleSlashCommand(rawArgs, cmdCtx),
        handler: async (rawArgs: unknown, cmdCtx?: unknown) =>
          await this.handleSlashCommand(rawArgs, cmdCtx),
      });
      if (typeof offCmd === "function") {
        this.globalDisposers.push(offCmd);
      }
    }
  }

  private extractAgentFromPayload(payload: unknown): DshAgentLike | null {
    if (!payload || typeof payload !== "object") return null;
    const obj = payload as Record<string, unknown>;
    if (obj.agent && typeof obj.agent === "object") {
      const candidate = obj.agent as DshAgentLike;
      if (candidate.session?.id && candidate.ctx) return candidate;
    }
    const direct = payload as DshAgentLike;
    if (direct.session?.id && direct.ctx) return direct;
    return null;
  }

  private resolveWorkspacePath(agent?: DshAgentLike): string {
    const wdSvc = readCtxService<DshWorkingDirectoryService>(
      this.ctx,
      "workingDirectory",
    );
    const resolved =
      (agent ? wdSvc?.get?.(agent.session) : undefined) ??
      agent?.session?.header?.cwd ??
      process.cwd();
    return resolved;
  }

  private getDefaultNetworkMode(): SandboxNetworkMode {
    const caps = this.getCapabilities();
    return caps.canEnforcePublicOnlyNetwork ? "public-only" : "none";
  }

  private getEffectiveNetworkMode(requested: SandboxNetworkMode): SandboxNetworkMode {
    const caps = this.getCapabilities();
    if (requested === "public-only" && !caps.canEnforcePublicOnlyNetwork) {
      return "none";
    }
    return requested;
  }

  private getOrCreateSession(sessionId: string): SessionRuntimeRecord {
    let rec = this.sessions.get(sessionId);
    if (!rec) {
      rec = {
        enabled: false,
        networkMode: this.getDefaultNetworkMode(),
        hasExplicitNetworkMode: false,
        workspacePath: null,
        worker: null,
        workerNetworkMode: null,
        workerWorkspacePath: null,
        workerStatus: "idle",
        workerError: null,
        backend: null,
        auditEvents: [],
        updatedAt: new Date().toISOString(),
      };
      this.sessions.set(sessionId, rec);
    }
    return rec;
  }

  private persistAll(): void {
    const out: Record<string, PersistedSessionSandboxEntry> = {};
    for (const [sessionId, rec] of this.sessions.entries()) {
      out[sessionId] = {
        enabled: rec.enabled,
        networkMode: rec.networkMode,
      };
    }
    writePersistedSessionSandboxes(this.filePath, out);
  }

  private recordAudit(
    sessionId: string,
    tool: string,
    summary: string,
    durationMs: number,
    status: SessionSandboxAuditStatus,
  ): void {
    const rec = this.getOrCreateSession(sessionId);
    rec.auditEvents.unshift({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      tool,
      summary,
      durationMs: Math.max(0, Math.round(durationMs)),
      status,
    });
    if (rec.auditEvents.length > MAX_AUDIT_EVENTS) {
      rec.auditEvents.length = MAX_AUDIT_EVENTS;
    }
    rec.updatedAt = new Date().toISOString();
  }

  trackAgent(agent: DshAgentLike): void {
    const sessionId = agent.session?.id;
    if (!sessionId) return;

    let set = this.agentsBySession.get(sessionId);
    if (!set) {
      set = new Set();
      this.agentsBySession.set(sessionId, set);
    }
    set.add(agent);

    const rec = this.getOrCreateSession(sessionId);
    rec.workspacePath = this.resolveWorkspacePath(agent);

    if (rec.enabled) {
      this.attachToAgent(sessionId, agent);
    }
  }

  private attachToAgent(sessionId: string, agent: DshAgentLike): void {
    if (this.agentDisposers.has(agent)) {
      return;
    }

    const disposers: Array<() => void> = [];
    const agentTools = agent.ctx.tools ?? readCtxService<DshPluginContext["tools"]>(agent.ctx, "tools");

    // 1. Restrict unsandboxed host tools while preserving web_search, web_fetch, ask_user_question, skill, etc.
    if (agentTools?.restrict) {
      const offRestrict = agentTools.restrict({
        deny: [...HOST_UNSANDBOXED_TOOLS],
      });
      if (typeof offRestrict === "function") {
        disposers.push(offRestrict);
      }
    }

    // 2. Fallback interceptor on tools/pre-execute
    if (typeof agent.ctx.on === "function") {
      const offPreExec = agent.ctx.on("tools/pre-execute", (rawEvent: unknown) => {
        const rec = this.sessions.get(sessionId);
        if (!rec?.enabled) return undefined;
        const toolName = this.extractToolNameFromPreExecute(rawEvent);
        if (toolName && HOST_UNSANDBOXED_TOOLS_SET.has(toolName)) {
          this.recordAudit(
            sessionId,
            toolName,
            "Blocked unsandboxed host tool",
            0,
            "denied",
          );
          return {
            kind: "deny",
            reason: DENY_REASON,
          };
        }
        return undefined;
      });
      if (typeof offPreExec === "function") {
        disposers.push(offPreExec);
      }
    }

    // 3. Register 6 sandbox_* tools
    if (agentTools?.register) {
      const toolDefs = this.buildSandboxToolDefinitions(sessionId, agent);
      for (const def of toolDefs) {
        const offTool = agentTools.register(def);
        if (typeof offTool === "function") {
          disposers.push(offTool);
        }
      }
    }

    // 4. Inject system prompt sandbox context
    const systemPromptSvc = readCtxService<DshSystemPromptService>(
      agent.ctx,
      "systemPrompt",
    );
    if (systemPromptSvc?.context) {
      const workspacePath = this.resolveWorkspacePath(agent);
      const offPrompt = systemPromptSvc.context({
        id: "agent-remote-session-sandbox",
        content: [
          `MXC Session Sandbox is ACTIVE for workspace "${workspacePath}".`,
          "Host file, shell, and terminal tools are disabled. Use sandbox_bash, sandbox_read, sandbox_write, sandbox_edit, sandbox_glob, and sandbox_grep instead.",
          "Safe built-in tools such as web_search, web_fetch, ask_user_question, and skill remain available.",
        ].join(" "),
      });
      if (typeof offPrompt === "function") {
        disposers.push(offPrompt);
      }
    }

    this.agentDisposers.set(agent, disposers);
  }

  private detachFromAgent(agent: DshAgentLike): void {
    const disposers = this.agentDisposers.get(agent);
    if (!disposers) return;
    this.agentDisposers.delete(agent);
    while (disposers.length > 0) {
      const fn = disposers.pop()!;
      try {
        fn();
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  private extractToolNameFromPreExecute(rawEvent: unknown): string | null {
    if (!rawEvent || typeof rawEvent !== "object") return null;
    const obj = rawEvent as Record<string, unknown>;
    if (typeof obj.toolName === "string") return obj.toolName;
    if (typeof obj.name === "string") return obj.name;
    if (
      obj.tool &&
      typeof obj.tool === "object" &&
      typeof (obj.tool as { name?: unknown }).name === "string"
    ) {
      return (obj.tool as { name: string }).name;
    }
    if (
      obj.call &&
      typeof obj.call === "object" &&
      typeof (obj.call as { name?: unknown }).name === "string"
    ) {
      return (obj.call as { name: string }).name;
    }
    return null;
  }

  private async ensureSessionWorker(
    sessionId: string,
    agent: DshAgentLike,
  ): Promise<SandboxWorkerHandle> {
    const rec = this.getOrCreateSession(sessionId);
    const workspacePath = this.resolveWorkspacePath(agent);
    const effectiveMode = this.getEffectiveNetworkMode(rec.networkMode);
    rec.workspacePath = workspacePath;

    if (
      rec.worker &&
      rec.worker.status === "running" &&
      rec.workerNetworkMode === effectiveMode &&
      rec.workerWorkspacePath === workspacePath
    ) {
      return rec.worker;
    }

    if (rec.worker) {
      await this.disposeSessionWorker(rec);
    }

    rec.workerStatus = "starting";
    rec.workerError = null;
    rec.updatedAt = new Date().toISOString();

    const denyPaths = [
      path.join(this.dshHome, ".credentials.yaml"),
      path.join(this.dshHome, "agent-remote"),
    ];

    try {
      const worker = await this.workerFactory({
        sessionId,
        workspacePath,
        networkMode: effectiveMode,
        denyPaths,
        ensureBinary: this.ensureBinary,
      });
      rec.worker = worker;
      rec.workerNetworkMode = effectiveMode;
      rec.workerWorkspacePath = workspacePath;
      rec.workerStatus = worker.status === "running" ? "running" : "error";
      rec.backend = worker.backend ?? rec.backend;
      rec.updatedAt = new Date().toISOString();
      return worker;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      rec.workerStatus = "error";
      rec.workerError = msg;
      rec.updatedAt = new Date().toISOString();
      throw err;
    }
  }

  private async disposeSessionWorker(rec: SessionRuntimeRecord): Promise<void> {
    const worker = rec.worker;
    rec.worker = null;
    rec.workerNetworkMode = null;
    rec.workerWorkspacePath = null;
    rec.workerStatus = "idle";
    rec.workerError = null;
    if (worker) {
      try {
        await worker.dispose();
      } catch {
        // Ignore
      }
    }
  }

  private buildSandboxToolDefinitions(
    sessionId: string,
    agent: DshAgentLike,
  ): DshToolDefinition[] {
    const createTool = (
      sandboxToolName: (typeof SANDBOX_TOOL_NAMES)[number],
      workerToolName: string,
      description: string,
      parameters: z.ZodType,
    ): DshToolDefinition => ({
      name: sandboxToolName,
      description,
      parameters,
      output: {
        schema: SandboxToolOutputSchema,
        render: (output) => output.text,
      },
      execute: async (input, execCtx) => {
        const startedAt = Date.now();
        const summary = summarizeToolCall(sandboxToolName, input ?? {});
        try {
          const worker = await this.ensureSessionWorker(sessionId, agent);
          const result = await worker.call(
            workerToolName,
            input ?? {},
            execCtx?.signal,
          );
          const durationMs = Date.now() - startedAt;
          this.recordAudit(
            sessionId,
            sandboxToolName,
            summary,
            durationMs,
            result.isError ? "error" : "ok",
          );
          return result;
        } catch (err) {
          const durationMs = Date.now() - startedAt;
          const message = err instanceof Error ? err.message : String(err);
          this.recordAudit(sessionId, sandboxToolName, summary, durationMs, "error");
          return { text: message, isError: true };
        }
      },
    });

    return [
      createTool(
        "sandbox_bash",
        "bash",
        "Execute a shell command inside the MXC isolated session sandbox.",
        SandboxBashParamsSchema,
      ),
      createTool(
        "sandbox_read",
        "read",
        "Read UTF-8 text file contents inside the sandboxed workspace.",
        SandboxReadParamsSchema,
      ),
      createTool(
        "sandbox_write",
        "write",
        "Write UTF-8 text file contents inside the sandboxed workspace.",
        SandboxWriteParamsSchema,
      ),
      createTool(
        "sandbox_edit",
        "edit",
        "Replace exact text inside a file in the sandboxed workspace.",
        SandboxEditParamsSchema,
      ),
      createTool(
        "sandbox_glob",
        "glob",
        "Find files matching a glob pattern inside the sandboxed workspace.",
        SandboxGlobParamsSchema,
      ),
      createTool(
        "sandbox_grep",
        "grep",
        "Search file contents by regex inside the sandboxed workspace.",
        SandboxGrepParamsSchema,
      ),
    ];
  }

  getState(sessionId: string): SessionSandboxState {
    const rec = this.getOrCreateSession(sessionId);
    const caps = this.getCapabilities();
    const agents = this.agentsBySession.get(sessionId);
    const firstAgent = agents ? [...agents][0] : undefined;
    const workspacePath =
      rec.workspacePath ??
      (firstAgent ? this.resolveWorkspacePath(firstAgent) : null);

    return {
      sessionId,
      enabled: rec.enabled,
      networkMode: rec.networkMode,
      effectiveNetworkMode: this.getEffectiveNetworkMode(rec.networkMode),
      workspacePath,
      workerStatus: rec.workerStatus,
      workerError: rec.workerError,
      backend: rec.backend ?? extractBackendName(caps),
      canEnforceNoneNetwork: Boolean(caps.canEnforceNoneNetwork),
      canEnforcePublicOnlyNetwork: Boolean(caps.canEnforcePublicOnlyNetwork),
      publicOnlyUnavailableReason: caps.publicOnlyUnavailableReason ?? null,
      auditEvents: rec.auditEvents.map((e) => ({ ...e })),
      updatedAt: rec.updatedAt,
    };
  }

  async setState(
    sessionId: string,
    patch: UpdateSessionSandboxInput,
  ): Promise<SessionSandboxState> {
    const rec = this.getOrCreateSession(sessionId);
    const prevEnabled = rec.enabled;
    const prevEffectiveMode = this.getEffectiveNetworkMode(rec.networkMode);

    if (patch.networkMode !== undefined) {
      rec.networkMode = patch.networkMode;
      rec.hasExplicitNetworkMode = true;
    }

    if (patch.enabled !== undefined) {
      if (patch.enabled && !prevEnabled && !rec.hasExplicitNetworkMode && patch.networkMode === undefined) {
        rec.networkMode = this.getDefaultNetworkMode();
      }
      rec.enabled = Boolean(patch.enabled);
    }

    rec.updatedAt = new Date().toISOString();
    this.persistAll();

    const agents = this.agentsBySession.get(sessionId);
    const nextEffectiveMode = this.getEffectiveNetworkMode(rec.networkMode);

    if (rec.enabled) {
      if (agents) {
        for (const agent of agents) {
          this.attachToAgent(sessionId, agent);
        }
      }
      if (prevEnabled && prevEffectiveMode !== nextEffectiveMode && rec.worker) {
        await this.disposeSessionWorker(rec);
      }
    } else {
      if (agents) {
        for (const agent of agents) {
          this.detachFromAgent(agent);
        }
      }
      await this.disposeSessionWorker(rec);
    }

    return this.getState(sessionId);
  }

  clearAudit(sessionId: string): SessionSandboxState {
    const rec = this.getOrCreateSession(sessionId);
    rec.auditEvents = [];
    rec.updatedAt = new Date().toISOString();
    return this.getState(sessionId);
  }

  async handleSlashCommand(
    rawArgs: unknown,
    cmdCtx?: unknown,
  ): Promise<{ text: string; state: SessionSandboxState }> {
    const sessionId = this.extractSessionIdFromCommandContext(rawArgs, cmdCtx);
    const argText = this.extractArgTextFromCommand(rawArgs);
    const token = argText.trim().toLowerCase().split(/\s+/)[0] ?? "";

    let state: SessionSandboxState;
    if (!token) {
      const current = this.getState(sessionId);
      state = await this.setState(sessionId, { enabled: !current.enabled });
    } else if (token === "on" || token === "enable") {
      state = await this.setState(sessionId, { enabled: true });
    } else if (token === "off" || token === "disable") {
      state = await this.setState(sessionId, { enabled: false });
    } else if (token === "public-only" || token === "public") {
      state = await this.setState(sessionId, {
        enabled: true,
        networkMode: "public-only",
      });
    } else if (token === "none" || token === "offline") {
      state = await this.setState(sessionId, {
        enabled: true,
        networkMode: "none",
      });
    } else if (token === "status") {
      state = this.getState(sessionId);
    } else {
      state = this.getState(sessionId);
      return {
        text: `Unknown /sandbox option "${token}". Usage: /sandbox [on|off|public-only|none|status]`,
        state,
      };
    }

    const summary = state.enabled
      ? `Sandbox enabled for session "${sessionId}" (network: ${state.effectiveNetworkMode}${state.backend ? `, backend: ${state.backend}` : ""}).`
      : `Sandbox disabled for session "${sessionId}". Native host tools restored.`;

    return { text: summary, state };
  }

  private extractSessionIdFromCommandContext(
    rawArgs: unknown,
    cmdCtx?: unknown,
  ): string {
    const candidates = [cmdCtx, rawArgs];
    for (const c of candidates) {
      if (!c || typeof c !== "object") continue;
      const obj = c as Record<string, unknown>;
      if (typeof obj.sessionId === "string" && obj.sessionId) {
        return obj.sessionId;
      }
      if (
        obj.session &&
        typeof obj.session === "object" &&
        typeof (obj.session as { id?: unknown }).id === "string"
      ) {
        return (obj.session as { id: string }).id;
      }
      if (
        obj.agent &&
        typeof obj.agent === "object" &&
        (obj.agent as { session?: { id?: unknown } }).session?.id
      ) {
        return String((obj.agent as { session: { id: string } }).session.id);
      }
    }
    return "default";
  }

  private extractArgTextFromCommand(rawArgs: unknown): string {
    if (typeof rawArgs === "string") return rawArgs;
    if (Array.isArray(rawArgs)) return rawArgs.map(String).join(" ");
    if (rawArgs && typeof rawArgs === "object") {
      const obj = rawArgs as Record<string, unknown>;
      if (typeof obj.args === "string") return obj.args;
      if (Array.isArray(obj.args)) return obj.args.map(String).join(" ");
      if (typeof obj.input === "string") return obj.input;
      if (typeof obj.text === "string") return obj.text;
    }
    return "";
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    while (this.globalDisposers.length > 0) {
      const fn = this.globalDisposers.pop()!;
      try {
        fn();
      } catch {
        // Ignore
      }
    }

    for (const agent of Array.from(this.agentDisposers.keys())) {
      this.detachFromAgent(agent);
    }

    await Promise.all(
      Array.from(this.sessions.values()).map((rec) =>
        this.disposeSessionWorker(rec),
      ),
    );
  }
}
