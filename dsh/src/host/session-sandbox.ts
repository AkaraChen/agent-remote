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
  type DshCommandResult,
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

const SANDBOX_TOOL_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["text"],
  properties: {
    text: { type: "string" },
    isError: { type: "boolean" },
  },
};

const SANDBOX_BASH_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["command"],
  properties: {
    command: {
      type: "string",
      description: "Shell command to execute inside the MXC sandbox",
    },
    cwd: {
      type: "string",
      description: "Working directory relative to workspace root",
    },
    timeoutMs: {
      type: "integer",
      description: "Execution timeout in milliseconds (100-300000, default 30000)",
    },
  },
};

const SANDBOX_READ_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["path"],
  properties: {
    path: {
      type: "string",
      description: "File path relative to workspace root",
    },
    offset: {
      type: "integer",
      description: "1-based starting line number",
    },
    limit: {
      type: "integer",
      description: "Maximum number of lines (1-2000)",
    },
  },
};

const SANDBOX_WRITE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["path", "content"],
  properties: {
    path: {
      type: "string",
      description: "File path relative to workspace root",
    },
    content: {
      type: "string",
      description: "Full UTF-8 file contents to write",
    },
  },
};

const SANDBOX_EDIT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["path", "oldString", "newString"],
  properties: {
    path: {
      type: "string",
      description: "File path relative to workspace root",
    },
    oldString: {
      type: "string",
      description: "Exact substring to replace",
    },
    newString: {
      type: "string",
      description: "Replacement substring",
    },
    replaceAll: {
      type: "boolean",
      description: "Replace all occurrences when true",
    },
  },
};

const SANDBOX_GLOB_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["pattern"],
  properties: {
    pattern: {
      type: "string",
      description: "Glob pattern to match files",
    },
    path: {
      type: "string",
      description: "Optional subdirectory relative to workspace root",
    },
    ignore: {
      type: "array",
      items: { type: "string" },
      description: "Glob patterns to ignore",
    },
    limit: {
      type: "integer",
      description: "Maximum paths to return (1-2000)",
    },
  },
};

const SANDBOX_GREP_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["pattern"],
  properties: {
    pattern: {
      type: "string",
      description: "Regular expression pattern to search",
    },
    path: {
      type: "string",
      description: "Optional file or directory relative to workspace root",
    },
    glob: {
      type: "string",
      description: "Optional file glob filter",
    },
    caseInsensitive: {
      type: "boolean",
      description: "Case-insensitive search",
    },
    outputMode: {
      type: "string",
      enum: ["files_with_matches", "content", "count"],
      description: "Output mode",
    },
    limit: {
      type: "integer",
      description: "Maximum output lines (1-2000)",
    },
  },
};

const SandboxBashParamsSchema = z.object({
  command: z.string().min(1),
  cwd: z.string().optional(),
  timeoutMs: z.number().int().min(100).max(300_000).optional(),
});

const SandboxReadParamsSchema = z.object({
  path: z.string().min(1),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(2000).optional(),
});

const SandboxWriteParamsSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

const SandboxEditParamsSchema = z.object({
  path: z.string().min(1),
  oldString: z.string().min(1),
  newString: z.string(),
  replaceAll: z.boolean().optional(),
});

const SandboxGlobParamsSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().optional(),
  ignore: z.array(z.string()).optional(),
  limit: z.number().int().min(1).max(2000).optional(),
});

const SandboxGrepParamsSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().optional(),
  glob: z.string().optional(),
  caseInsensitive: z.boolean().optional(),
  outputMode: z.enum(["files_with_matches", "content", "count"]).optional(),
  limit: z.number().int().min(1).max(2000).optional(),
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
        } else if (
          msg.capabilities &&
          typeof msg.capabilities === "object" &&
          Array.isArray((msg.capabilities as { backends?: unknown }).backends)
        ) {
          const first = (
            msg.capabilities as { backends: Array<string | { backend?: string }> }
          ).backends[0];
          if (typeof first === "string" && first.trim()) {
            backend = first.trim();
          } else if (
            first &&
            typeof first === "object" &&
            typeof first.backend === "string" &&
            first.backend.trim()
          ) {
            backend = first.backend.trim();
          }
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
  resolveExistingBinaryPath?: () => string | null;
  getCapabilities: () => SandboxCapabilitiesSummary;
  workerFactory?: SandboxWorkerFactory;
  initialFeatureEnabled?: boolean;
}

const BINARY_NOT_READY_ERROR =
  "Sandbox runtime binary is not downloaded yet. Please go to Settings -> DSH Agent Share to download the sandbox component first.";

export class SessionSandboxController {
  private readonly ctx: DshPluginContext;
  private readonly dshHome: string;
  private readonly filePath: string;
  private readonly ensureBinary: () => Promise<string>;
  private readonly resolveExistingBinaryPath?: () => string | null;
  private readonly getCapabilities: () => SandboxCapabilitiesSummary;
  private readonly workerFactory: SandboxWorkerFactory;

  private readonly sessions = new Map<string, SessionRuntimeRecord>();
  private readonly agentsBySession = new Map<string, Set<DshAgentLike>>();
  private readonly agentDisposers = new Map<DshAgentLike, Array<() => void>>();
  private readonly globalDisposers: Array<() => void> = [];
  private featureEnabled: boolean;
  private disposed = false;

  constructor(options: SessionSandboxControllerOptions) {
    this.ctx = options.ctx;
    this.dshHome = options.dshHome;
    this.filePath = getSessionSandboxesFilePath(options.dshHome);
    this.ensureBinary = options.ensureBinary;
    this.resolveExistingBinaryPath = options.resolveExistingBinaryPath;
    this.getCapabilities = options.getCapabilities;
    this.workerFactory = options.workerFactory ?? spawnNdjsonSandboxWorker;
    this.featureEnabled = options.initialFeatureEnabled ?? true;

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

  isFeatureEnabled(): boolean {
    return this.featureEnabled;
  }

  async setFeatureEnabled(enabled: boolean): Promise<void> {
    this.featureEnabled = Boolean(enabled);
    if (!this.featureEnabled) {
      for (const agent of Array.from(this.agentDisposers.keys())) {
        this.detachFromAgent(agent);
      }
      const now = new Date().toISOString();
      const disposePromises: Array<Promise<void>> = [];
      for (const rec of this.sessions.values()) {
        if (rec.enabled) {
          rec.enabled = false;
          rec.updatedAt = now;
        }
        if (rec.worker) {
          disposePromises.push(this.disposeSessionWorker(rec));
        }
      }
      this.persistAll();
      await Promise.all(disposePromises);
    }
  }

  init(): void {
    // 1. Hook future agents via `agent/created` and clean up on `agent/disposed`
    if (typeof this.ctx.on === "function") {
      const offCreated = this.ctx.on("agent/created", (payload: unknown) => {
        const agent = this.extractAgentFromPayload(payload);
        if (agent) {
          this.trackAgent(agent);
        }
      });
      if (typeof offCreated === "function") {
        this.globalDisposers.push(offCreated);
      }

      const offDisposed = this.ctx.on("agent/disposed", (payload: unknown) => {
        const agent = this.extractAgentFromPayload(payload);
        if (agent) {
          this.untrackAgent(agent);
        }
      });
      if (typeof offDisposed === "function") {
        this.globalDisposers.push(offDisposed);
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

    // 3. Register `/sandbox` slash command (real `@deepseek-ai/dsh-commands` contract)
    const commandsSvc = readCtxService<DshCommandsService>(this.ctx, "commands");
    if (commandsSvc?.register) {
      const offCmd = commandsSvc.register({
        name: "sandbox",
        description:
          "Toggle or configure session MXC sandbox (/sandbox [on|off|public-only|none|status])",
        input: { hint: "[on|off|public-only|none|status]" },
        handler: async (invocation) => await this.handleSlashCommand(invocation),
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

    if (this.featureEnabled && rec.enabled) {
      this.attachToAgent(sessionId, agent);
    }
  }

  private untrackAgent(agent: DshAgentLike): void {
    this.detachFromAgent(agent);
    const sessionId = agent.session?.id;
    if (!sessionId) return;
    const set = this.agentsBySession.get(sessionId);
    if (set) {
      set.delete(agent);
      if (set.size === 0) {
        this.agentsBySession.delete(sessionId);
      }
    }
  }

  private ensureTrackedLiveAgent(sessionId: string): void {
    const existing = this.agentsBySession.get(sessionId);
    if (existing && existing.size > 0) {
      return;
    }
    const agentsSvc = readCtxService<DshAgentsService>(this.ctx, "agents");
    const liveAgent = agentsSvc?.get?.(sessionId);
    if (liveAgent && liveAgent.session?.id) {
      this.trackAgent(liveAgent);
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

    // 2. Fallback interceptor on tools/pre-execute (Cordis `@mode waterfall` contract:
    //    MUST call `await next()` when allowing so legitimate tools continue executing!)
    if (typeof agent.ctx.on === "function") {
      const offPreExec = agent.ctx.on(
        "tools/pre-execute",
        async (rawEvent: unknown, next?: unknown) => {
          const rec = this.sessions.get(sessionId);
          if (rec?.enabled) {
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
          }
          if (typeof next === "function") {
            return await (next as () => Promise<unknown> | unknown)();
          }
          return { kind: "allow" };
        },
      );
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

    // 4. Inject system prompt sandbox context (real `@deepseek-ai/dsh-system-prompt` contract)
    const systemPromptSvc = readCtxService<DshSystemPromptService>(
      agent.ctx,
      "systemPrompt",
    );
    if (systemPromptSvc?.context) {
      const workspacePath = this.resolveWorkspacePath(agent);
      const baseOrder =
        typeof systemPromptSvc.getContextOrder === "function"
          ? systemPromptSvc.getContextOrder("SANDBOX_POLICY")
          : 50;
      const offPrompt = systemPromptSvc.context({
        name: "agent-remote:session-sandbox",
        order: (Number.isFinite(baseOrder) ? baseOrder : 50) + 1,
        text: () =>
          [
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
      workerToolName: "Bash" | "Read" | "Write" | "Edit" | "Glob" | "Grep",
      description: string,
      parametersJsonSchema: Record<string, unknown>,
      zodValidator: z.ZodType,
    ): DshToolDefinition => ({
      name: sandboxToolName,
      description,
      parameters: parametersJsonSchema,
      output: {
        schema: SANDBOX_TOOL_OUTPUT_JSON_SCHEMA,
        render: (_args, value) => [{ type: "text", text: value.text }],
      },
      execute: async (rawInput, execCtx) => {
        const startedAt = Date.now();
        const summary = summarizeToolCall(sandboxToolName, rawInput ?? {});
        try {
          const parsedInput = zodValidator.parse(rawInput ?? {}) as Record<
            string,
            unknown
          >;
          const worker = await this.ensureSessionWorker(sessionId, agent);
          const result = await worker.call(
            workerToolName,
            parsedInput,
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
          return result.isError !== undefined
            ? { text: result.text, isError: result.isError }
            : { text: result.text };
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
        "Bash",
        "Execute a shell command inside the MXC isolated session sandbox.",
        SANDBOX_BASH_JSON_SCHEMA,
        SandboxBashParamsSchema,
      ),
      createTool(
        "sandbox_read",
        "Read",
        "Read UTF-8 text file contents inside the sandboxed workspace.",
        SANDBOX_READ_JSON_SCHEMA,
        SandboxReadParamsSchema,
      ),
      createTool(
        "sandbox_write",
        "Write",
        "Write UTF-8 text file contents inside the sandboxed workspace.",
        SANDBOX_WRITE_JSON_SCHEMA,
        SandboxWriteParamsSchema,
      ),
      createTool(
        "sandbox_edit",
        "Edit",
        "Replace exact text inside a file in the sandboxed workspace.",
        SANDBOX_EDIT_JSON_SCHEMA,
        SandboxEditParamsSchema,
      ),
      createTool(
        "sandbox_glob",
        "Glob",
        "Find files matching a glob pattern inside the sandboxed workspace.",
        SANDBOX_GLOB_JSON_SCHEMA,
        SandboxGlobParamsSchema,
      ),
      createTool(
        "sandbox_grep",
        "Grep",
        "Search file contents by regex inside the sandboxed workspace.",
        SANDBOX_GREP_JSON_SCHEMA,
        SandboxGrepParamsSchema,
      ),
    ];
  }

  private isBinaryReady(): boolean {
    if (!this.resolveExistingBinaryPath) {
      return true;
    }
    return Boolean(this.resolveExistingBinaryPath());
  }

  getState(sessionId: string): SessionSandboxState {
    this.ensureTrackedLiveAgent(sessionId);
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
      binaryReady: this.isBinaryReady(),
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
    if (!this.featureEnabled && patch.enabled === true) {
      throw new Error("Session sandbox feature is disabled in plugin settings.");
    }
    if (patch.enabled === true && !this.isBinaryReady()) {
      throw new Error(BINARY_NOT_READY_ERROR);
    }
    this.ensureTrackedLiveAgent(sessionId);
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
  ): Promise<DshCommandResult> {
    const sessionId = this.extractSessionIdFromCommandContext(rawArgs, cmdCtx);
    const argText = this.extractArgTextFromCommand(rawArgs);
    const token = argText.trim().toLowerCase().split(/\s+/)[0] ?? "";

    if (!this.featureEnabled) {
      if (token === "status") {
        return {
          kind: "success",
          text: "Session sandbox feature is disabled in DSH Agent Share plugin settings.",
        };
      }
      if (token === "off" || token === "disable") {
        await this.setState(sessionId, { enabled: false });
        return {
          kind: "success",
          text: `Sandbox disabled for session "${sessionId}". Native host tools restored.`,
        };
      }
      return {
        kind: "error",
        text: "Session sandbox feature is disabled in DSH Agent Share plugin settings. Re-enable it in Settings -> DSH Agent Share.",
      };
    }

    let state: SessionSandboxState;
    try {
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
        return {
          kind: "error",
          text: `Unknown /sandbox option "${token}". Usage: /sandbox [on|off|public-only|none|status]`,
        };
      }
    } catch (err) {
      return {
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      };
    }

    const summary = state.enabled
      ? `Sandbox enabled for session "${sessionId}" (network: ${state.effectiveNetworkMode}${state.backend ? `, backend: ${state.backend}` : ""}).`
      : `Sandbox disabled for session "${sessionId}". Native host tools restored.`;

    return { kind: "success", text: summary };
  }

  private extractSessionIdFromCommandContext(
    rawArgs: unknown,
    cmdCtx?: unknown,
  ): string {
    const candidates = [rawArgs, cmdCtx];
    for (const c of candidates) {
      if (!c || typeof c !== "object") continue;
      const obj = c as Record<string, unknown>;
      if (
        obj.agent &&
        typeof obj.agent === "object" &&
        (obj.agent as { session?: { id?: unknown } }).session?.id
      ) {
        return String((obj.agent as { session: { id: string } }).session.id);
      }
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
    }
    return "default";
  }

  private extractArgTextFromCommand(rawArgs: unknown): string {
    if (typeof rawArgs === "string") return rawArgs;
    if (Array.isArray(rawArgs)) return rawArgs.map(String).join(" ");
    if (rawArgs && typeof rawArgs === "object") {
      const obj = rawArgs as Record<string, unknown>;
      if (typeof obj.rawInput === "string") return obj.rawInput;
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
