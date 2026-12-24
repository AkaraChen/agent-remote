import { spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  serveMcpTools,
  type HostTool,
  type HostToolResult,
  type ServedMcpTools,
} from "@botiverse/oar/mcp";
import { createPatch } from "diff";
import fg from "fast-glob";
import { z } from "zod";
import { resolveRipgrepPath } from "../runtime/native-assets.ts";
import {
  DEFAULT_SENSITIVE_HOME_SUBDIRS,
  runInSandbox,
  type SandboxNetworkMode,
} from "../sandbox/index.ts";
import { killProcessTree, resolveWorkspacePath } from "./workspace-path.ts";

export { resolveWorkspacePath, WorkspacePathError } from "./workspace-path.ts";

const MAX_READ_BYTES = 128 * 1024;
const MAX_GREP_BYTES = 128 * 1024;
const MAX_BASH_OUTPUT_BYTES = 128 * 1024;
const DEFAULT_GLOB_IGNORE = [".git/**", "node_modules/**"];

export type AuthorizeToolCallFn = (req: {
  toolName: string;
  input: Record<string, unknown>;
  readOnly: boolean;
  signal: AbortSignal;
}) => Promise<{ allowed: true } | { allowed: false; reason?: string }>;

export interface WorkspaceSandboxBashConfig {
  networkMode?: SandboxNetworkMode;
  sessionTempDir?: string;
  extraEnv?: Record<string, string>;
  extraReadonlyPaths?: readonly string[];
  extraDeniedPaths?: readonly string[];
}

export interface CreateWorkspaceToolsOptions {
  workspaceRoot: string;
  bashMode?: "host" | "sandbox";
  sandbox?: WorkspaceSandboxBashConfig;
  authorizeToolCall?: AuthorizeToolCallFn;
}

export interface ServeWorkspaceMcpOptions extends CreateWorkspaceToolsOptions {
  name?: string;
  instructions?: string;
}

const ReadInputSchema = z.object({
  path: z.string().min(1).describe("File path relative to workspaceRoot"),
  offset: z.number().int().min(1).optional().describe("1-based starting line number (default 1)"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(2000)
    .optional()
    .describe("Maximum number of lines to read (default 500)"),
});

const WriteInputSchema = z.object({
  path: z.string().min(1).describe("File path relative to workspaceRoot"),
  content: z.string().describe("Full UTF-8 file contents to write"),
});

const EditInputSchema = z.object({
  path: z.string().min(1).describe("File path relative to workspaceRoot"),
  oldString: z.string().min(1).describe("Exact substring to replace"),
  newString: z.string().describe("Replacement substring"),
  replaceAll: z
    .boolean()
    .optional()
    .describe("Replace all occurrences when true (default false)"),
});

const GlobInputSchema = z.object({
  pattern: z.string().min(1).describe("Glob pattern to match files"),
  path: z.string().optional().describe("Optional subdirectory relative to workspaceRoot"),
  ignore: z
    .array(z.string())
    .optional()
    .describe('Glob patterns to ignore (default [".git/**", "node_modules/**"])'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(2000)
    .optional()
    .describe("Maximum number of paths to return (default 500)"),
});

const GrepInputSchema = z.object({
  pattern: z.string().min(1).describe("Regular expression pattern to search"),
  path: z.string().optional().describe("Optional file or directory relative to workspaceRoot"),
  glob: z.string().optional().describe("Optional file glob filter passed to ripgrep"),
  caseInsensitive: z.boolean().optional().describe("Case-insensitive search (-i)"),
  outputMode: z
    .enum(["files_with_matches", "content", "count"])
    .optional()
    .describe('Output mode: "content" (default), "files_with_matches", or "count"'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(2000)
    .optional()
    .describe("Maximum number of output lines (default 200)"),
});

const BashInputSchema = z.object({
  command: z.string().min(1).describe("Shell command to execute"),
  cwd: z.string().optional().describe("Working directory relative to workspaceRoot"),
  timeoutMs: z
    .number()
    .int()
    .min(100)
    .max(300_000)
    .optional()
    .describe("Execution timeout in milliseconds (default 30000)"),
});

function errorResult(message: string): HostToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function textResult(text: string): HostToolResult {
  return {
    content: [{ type: "text", text }],
  };
}

function assertNotBinary(buf: Buffer, filePath: string): void {
  const sampleLen = Math.min(buf.byteLength, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) {
      throw new Error(`Refusing to read binary file: ${filePath}`);
    }
  }
}

function decodeUtf8Strict(buf: Buffer, filePath: string): string {
  assertNotBinary(buf, filePath);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new Error(`File is not valid UTF-8 text: ${filePath}`);
  }
}

function atomicWriteUtf8(targetPath: string, content: string): number {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const bytes = Buffer.from(content, "utf8");
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, bytes);
  fs.renameSync(tmpPath, targetPath);
  return bytes.byteLength;
}

function toToolInputSchema(schema: z.ZodType): Readonly<Record<string, unknown>> {
  return z.toJSONSchema(schema) as Readonly<Record<string, unknown>>;
}

function wrapTool<TSchema extends z.ZodType>(params: {
  name: string;
  description: string;
  schema: TSchema;
  readOnly: boolean;
  authorizeToolCall?: AuthorizeToolCallFn;
  execute: (
    parsed: z.infer<TSchema>,
    context: { readonly signal: AbortSignal },
  ) => Promise<HostToolResult> | HostToolResult;
}): HostTool {
  return {
    name: params.name,
    description: params.description,
    inputSchema: toToolInputSchema(params.schema),
    annotations: params.readOnly ? { readOnlyHint: true } : { destructiveHint: true },
    handler: async (rawInput, context) => {
      const parsed = params.schema.safeParse(rawInput);
      if (!parsed.success) {
        return errorResult(`Invalid arguments for ${params.name}: ${parsed.error.message}`);
      }

      if (params.authorizeToolCall) {
        const decision = await params.authorizeToolCall({
          toolName: params.name,
          input: parsed.data as Record<string, unknown>,
          readOnly: params.readOnly,
          signal: context.signal,
        });
        if (!decision.allowed) {
          return errorResult(
            decision.reason || `Tool "${params.name}" was denied by authorization policy.`,
          );
        }
      }

      try {
        return await params.execute(parsed.data, context);
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

async function runHostBash(params: {
  command: string;
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; aborted: boolean }> {
  if (params.signal.aborted) {
    return { stdout: "", stderr: "Aborted before start", exitCode: null, timedOut: false, aborted: true };
  }

  const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
  const shellArgs = process.platform === "win32" ? ["/c", params.command] : ["-c", params.command];

  const child = spawnChild(shell, shellArgs, {
    cwd: params.cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let timedOut = false;
  let aborted = false;

  const killChildTree = async () => {
    if (child.pid !== undefined) {
      await killProcessTree(child.pid, "SIGKILL");
    } else {
      child.kill("SIGKILL");
    }
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    if (stdoutBytes < MAX_BASH_OUTPUT_BYTES) {
      const remaining = MAX_BASH_OUTPUT_BYTES - stdoutBytes;
      stdoutChunks.push(chunk.subarray(0, remaining));
      stdoutBytes += Math.min(chunk.byteLength, remaining);
    } else {
      stdoutTruncated = true;
    }
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBytes < MAX_BASH_OUTPUT_BYTES) {
      const remaining = MAX_BASH_OUTPUT_BYTES - stderrBytes;
      stderrChunks.push(chunk.subarray(0, remaining));
      stderrBytes += Math.min(chunk.byteLength, remaining);
    } else {
      stderrTruncated = true;
    }
  });

  const onAbort = () => {
    aborted = true;
    void killChildTree();
  };
  params.signal.addEventListener("abort", onAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    void killChildTree();
  }, params.timeoutMs);

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  }).finally(() => {
    clearTimeout(timer);
    params.signal.removeEventListener("abort", onAbort);
  });

  let stdout = Buffer.concat(stdoutChunks).toString("utf8");
  let stderr = Buffer.concat(stderrChunks).toString("utf8");
  if (stdoutTruncated) stdout += "\n...[stdout truncated]";
  if (stderrTruncated) stderr += "\n...[stderr truncated]";

  return { stdout, stderr, exitCode, timedOut, aborted };
}

function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isSameOrWithinPath(ancestor: string, candidate: string): boolean {
  if (ancestor === candidate) return true;
  const prefix = ancestor.endsWith(path.sep) ? ancestor : `${ancestor}${path.sep}`;
  return candidate.startsWith(prefix);
}

function getEffectiveHomeDirs(): string[] {
  const dirs = new Set<string>();
  const envHome = process.env.HOME?.trim();
  if (envHome) {
    dirs.add(path.resolve(envHome));
  }
  const osHome = os.homedir();
  if (osHome) {
    dirs.add(path.resolve(osHome));
  }
  return Array.from(dirs);
}

function buildSandboxToolDeniedPaths(
  realRoot: string,
  extraDeniedPaths?: readonly string[],
): string[] {
  const denied = new Set<string>();

  const addCandidate = (candidate: string, skipIfCoversRoot: boolean) => {
    if (!candidate || !candidate.trim()) return;
    const resolved = path.resolve(candidate);
    const real = safeRealpath(resolved);
    if (
      skipIfCoversRoot &&
      (isSameOrWithinPath(resolved, realRoot) || isSameOrWithinPath(real, realRoot))
    ) {
      return;
    }
    denied.add(resolved);
    denied.add(real);
  };

  for (const homeDir of getEffectiveHomeDirs()) {
    for (const sub of DEFAULT_SENSITIVE_HOME_SUBDIRS) {
      addCandidate(path.join(homeDir, sub), true);
    }
  }

  for (const extra of extraDeniedPaths ?? []) {
    addCandidate(extra, false);
  }

  return Array.from(denied);
}

/**
 * Creates the 6 Machine-as-Tool workspace tools (`Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`)
 * scoped strictly to `workspaceRoot`.
 */
export function createWorkspaceTools(options: CreateWorkspaceToolsOptions): HostTool[] {
  const realRoot = fs.realpathSync(options.workspaceRoot);
  const bashMode = options.bashMode ?? "host";
  const sandboxDeniedPaths =
    bashMode === "sandbox"
      ? buildSandboxToolDeniedPaths(realRoot, options.sandbox?.extraDeniedPaths)
      : [];

  const isDeniedPath = (targetPath: string): boolean => {
    if (sandboxDeniedPaths.length === 0) return false;
    const resolved = path.resolve(targetPath);
    const real = safeRealpath(resolved);
    for (const denied of sandboxDeniedPaths) {
      if (isSameOrWithinPath(denied, resolved) || isSameOrWithinPath(denied, real)) {
        return true;
      }
    }
    return false;
  };

  const assertNotDeniedPath = (targetPath: string, displayPath: string): void => {
    if (isDeniedPath(targetPath)) {
      throw new Error(
        `EACCES: permission denied for path "${displayPath}" (blocked by sandbox deny-path policy).`,
      );
    }
  };

  const readTool = wrapTool({
    name: "Read",
    description: "Read a UTF-8 text file within the workspace with 1-based line numbers.",
    schema: ReadInputSchema,
    readOnly: true,
    authorizeToolCall: options.authorizeToolCall,
    execute: (input) => {
      const targetPath = resolveWorkspacePath(realRoot, input.path);
      assertNotDeniedPath(targetPath, input.path);
      const stat = fs.statSync(targetPath);
      if (stat.isDirectory()) {
        throw new Error(`Cannot read directory as file: ${input.path}`);
      }

      const raw = fs.readFileSync(targetPath);
      const text = decodeUtf8Strict(raw, input.path);
      const lines = text.split(/\r?\n/);
      const offset = input.offset ?? 1;
      const limit = input.limit ?? 500;
      const startIdx = Math.max(0, offset - 1);
      const endIdx = Math.min(lines.length, startIdx + limit);

      const outLines: string[] = [];
      let totalBytes = 0;
      let truncatedByBytes = false;

      for (let i = startIdx; i < endIdx; i++) {
        const formatted = `${i + 1}\t${lines[i] ?? ""}`;
        const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
        if (totalBytes + lineBytes > MAX_READ_BYTES) {
          truncatedByBytes = true;
          break;
        }
        outLines.push(formatted);
        totalBytes += lineBytes;
      }

      if (truncatedByBytes || endIdx < lines.length) {
        outLines.push(
          `[truncated: showed lines ${offset}-${startIdx + outLines.length} of ${lines.length}]`,
        );
      }

      return textResult(outLines.join("\n"));
    },
  });

  const writeTool = wrapTool({
    name: "Write",
    description: "Create or atomically overwrite a UTF-8 file inside the workspace.",
    schema: WriteInputSchema,
    readOnly: false,
    authorizeToolCall: options.authorizeToolCall,
    execute: (input) => {
      const targetPath = resolveWorkspacePath(realRoot, input.path);
      assertNotDeniedPath(targetPath, input.path);
      const bytesWritten = atomicWriteUtf8(targetPath, input.content);
      const rel = path.relative(realRoot, targetPath);
      return textResult(`Wrote ${bytesWritten} bytes to ${rel}`);
    },
  });

  const editTool = wrapTool({
    name: "Edit",
    description: "Perform exact string replacement in a UTF-8 workspace file and return a unified diff.",
    schema: EditInputSchema,
    readOnly: false,
    authorizeToolCall: options.authorizeToolCall,
    execute: (input) => {
      const targetPath = resolveWorkspacePath(realRoot, input.path);
      assertNotDeniedPath(targetPath, input.path);
      const raw = fs.readFileSync(targetPath);
      const original = decodeUtf8Strict(raw, input.path);

      let occurrences = 0;
      let searchIdx = 0;
      while (true) {
        const found = original.indexOf(input.oldString, searchIdx);
        if (found === -1) break;
        occurrences += 1;
        searchIdx = found + input.oldString.length;
      }

      if (occurrences === 0) {
        throw new Error(`oldString not found in ${input.path}`);
      }
      if (!input.replaceAll && occurrences > 1) {
        throw new Error(
          `oldString matched ${occurrences} times in ${input.path}; provide more surrounding context or set replaceAll: true.`,
        );
      }

      const updated = input.replaceAll
        ? original.split(input.oldString).join(input.newString)
        : original.replace(input.oldString, () => input.newString);

      atomicWriteUtf8(targetPath, updated);
      const rel = path.relative(realRoot, targetPath);
      const patch = createPatch(rel, original, updated, "before", "after");
      return textResult(patch);
    },
  });

  const globTool = wrapTool({
    name: "Glob",
    description: "Find files matching a glob pattern inside the workspace, sorted by mtime descending.",
    schema: GlobInputSchema,
    readOnly: true,
    authorizeToolCall: options.authorizeToolCall,
    execute: async (input) => {
      const baseDir = resolveWorkspacePath(realRoot, input.path ?? ".");
      assertNotDeniedPath(baseDir, input.path ?? ".");
      const stat = fs.statSync(baseDir);
      if (!stat.isDirectory()) {
        throw new Error(`Glob base path is not a directory: ${input.path ?? "."}`);
      }

      const ignorePatterns = [...(input.ignore ?? DEFAULT_GLOB_IGNORE)];
      for (const denied of sandboxDeniedPaths) {
        if (isSameOrWithinPath(baseDir, denied) && denied !== baseDir) {
          const rel = path.relative(baseDir, denied).replaceAll("\\", "/");
          if (rel && !rel.startsWith("..")) {
            ignorePatterns.push(rel, `${rel}/**`);
          }
        }
      }

      const rawEntries = await fg(input.pattern, {
        cwd: baseDir,
        followSymbolicLinks: false,
        ignore: ignorePatterns,
        onlyFiles: true,
        stats: true,
      });

      const entries =
        sandboxDeniedPaths.length === 0
          ? rawEntries
          : rawEntries.filter((entry) => !isDeniedPath(path.join(baseDir, entry.path)));

      entries.sort((a, b) => (b.stats?.mtimeMs ?? 0) - (a.stats?.mtimeMs ?? 0));
      const limit = input.limit ?? 500;
      const sliced = entries.slice(0, limit);
      const relPaths = sliced.map((entry) => {
        const abs = path.join(baseDir, entry.path);
        return path.relative(realRoot, abs).replaceAll("\\", "/");
      });

      if (relPaths.length === 0) {
        return textResult("");
      }

      const suffix =
        entries.length > limit
          ? `\n[truncated: showed ${limit} of ${entries.length} matches]`
          : "";
      return textResult(`${relPaths.join("\n")}${suffix}`);
    },
  });

  const grepTool = wrapTool({
    name: "Grep",
    description: "Search text in workspace files using ripgrep (--no-follow).",
    schema: GrepInputSchema,
    readOnly: true,
    authorizeToolCall: options.authorizeToolCall,
    execute: async (input, context) => {
      const searchTarget = resolveWorkspacePath(realRoot, input.path ?? ".");
      assertNotDeniedPath(searchTarget, input.path ?? ".");
      const searchTargetIsDir = fs.statSync(searchTarget).isDirectory();
      const rgPath = await resolveRipgrepPath();
      const mode = input.outputMode ?? "content";
      const limit = input.limit ?? 200;

      const args = ["--no-follow", "--color=never", "--no-heading"];
      if (mode === "files_with_matches") {
        args.push("--files-with-matches");
      } else if (mode === "count") {
        args.push("--count");
      } else {
        args.push("--line-number");
      }

      if (input.caseInsensitive) {
        args.push("--ignore-case");
      }
      if (input.glob) {
        args.push("--glob", input.glob);
      }

      if (searchTargetIsDir && sandboxDeniedPaths.length > 0) {
        const addedExcludes = new Set<string>();
        for (const denied of sandboxDeniedPaths) {
          if (isSameOrWithinPath(searchTarget, denied) && denied !== searchTarget) {
            const rel = path.relative(searchTarget, denied).replaceAll("\\", "/");
            if (rel && !rel.startsWith("..") && !addedExcludes.has(rel)) {
              addedExcludes.add(rel);
              args.push("--glob", `!${rel}`, "--glob", `!${rel}/**`);
            }
          }
        }
      }

      args.push("--", input.pattern, searchTarget);

      if (context.signal.aborted) {
        return errorResult("Grep aborted.");
      }

      const child = spawnChild(rgPath, args, {
        cwd: realRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let truncatedByBytes = false;
      let aborted = false;

      const killRg = () => {
        if (child.pid !== undefined) {
          void killProcessTree(child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      };

      const onAbort = () => {
        aborted = true;
        killRg();
      };
      context.signal.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutBytes < MAX_GREP_BYTES) {
          const remaining = MAX_GREP_BYTES - stdoutBytes;
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes += Math.min(chunk.byteLength, remaining);
        } else if (!truncatedByBytes) {
          truncatedByBytes = true;
          killRg();
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk);
      });

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve(code));
      }).finally(() => {
        context.signal.removeEventListener("abort", onAbort);
      });

      if (aborted) {
        return errorResult("Grep aborted.");
      }

      // ripgrep returns exit code 1 when no matches are found
      if (exitCode === 1 && stdoutBytes === 0) {
        return textResult("");
      }

      if (exitCode !== 0 && exitCode !== 1 && !truncatedByBytes) {
        const errText = Buffer.concat(stderrChunks).toString("utf8").trim();
        return errorResult(errText || `ripgrep exited with code ${exitCode}`);
      }

      const rawOutput = Buffer.concat(stdoutChunks).toString("utf8").trimEnd();
      if (!rawOutput) {
        return textResult("");
      }

      const extractMatchedFilePath = (line: string): string | null => {
        if (!searchTargetIsDir) {
          return searchTarget;
        }
        if (mode === "files_with_matches") {
          return line;
        }
        if (mode === "count") {
          const match = /^(.+):\d+$/.exec(line);
          return match?.[1] ?? null;
        }
        const match = /^(.+?):\d+:/.exec(line);
        return match?.[1] ?? null;
      };

      const prefix = `${realRoot}${path.sep}`;
      const lines = rawOutput
        .split(/\r?\n/)
        .filter((line) => {
          if (sandboxDeniedPaths.length === 0) return true;
          const matchedFile = extractMatchedFilePath(line);
          if (!matchedFile) return true;
          const absMatched = path.isAbsolute(matchedFile)
            ? matchedFile
            : path.resolve(realRoot, matchedFile);
          return !isDeniedPath(absMatched);
        })
        .map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : line));

      if (lines.length === 0) {
        return textResult("");
      }

      const sliced = lines.slice(0, limit);
      if (lines.length > limit || truncatedByBytes) {
        sliced.push(`[truncated: showed ${sliced.length} lines]`);
      }

      return textResult(sliced.join("\n"));
    },
  });

  const bashTool = wrapTool({
    name: "Bash",
    description: "Execute a shell command within the workspace directory.",
    schema: BashInputSchema,
    readOnly: false,
    authorizeToolCall: options.authorizeToolCall,
    execute: async (input, context) => {
      const resolvedCwd = resolveWorkspacePath(realRoot, input.cwd ?? ".");
      const stat = fs.statSync(resolvedCwd);
      if (!stat.isDirectory()) {
        throw new Error(`Bash cwd is not a directory: ${input.cwd ?? "."}`);
      }

      const timeoutMs = input.timeoutMs ?? 30_000;

      if (bashMode === "sandbox") {
        const result = await runInSandbox({
          command: input.command,
          workspaceRoot: realRoot,
          workingDirectory: resolvedCwd,
          timeoutMs,
          signal: context.signal,
          networkMode: options.sandbox?.networkMode ?? "none",
          sessionTempDir: options.sandbox?.sessionTempDir,
          extraEnv: options.sandbox?.extraEnv,
          extraReadonlyPaths: options.sandbox?.extraReadonlyPaths,
          extraDeniedPaths: options.sandbox?.extraDeniedPaths,
        });

        const output = [
          `exitCode: ${result.exitCode}`,
          result.timedOut ? "timedOut: true" : null,
          result.stdout ? `stdout:\n${result.stdout}` : null,
          result.stderr ? `stderr:\n${result.stderr}` : null,
        ]
          .filter(Boolean)
          .join("\n");

        return result.exitCode === 0 && !result.timedOut
          ? textResult(output)
          : errorResult(output);
      }

      const result = await runHostBash({
        command: input.command,
        cwd: resolvedCwd,
        timeoutMs,
        signal: context.signal,
      });

      const output = [
        `exitCode: ${result.exitCode ?? "null"}`,
        result.timedOut ? "timedOut: true" : null,
        result.aborted ? "aborted: true" : null,
        result.stdout ? `stdout:\n${result.stdout}` : null,
        result.stderr ? `stderr:\n${result.stderr}` : null,
      ]
        .filter(Boolean)
        .join("\n");

      return result.exitCode === 0 && !result.timedOut && !result.aborted
        ? textResult(output)
        : errorResult(output);
    },
  });

  return [readTool, writeTool, editTool, globTool, grepTool, bashTool];
}

/**
 * Starts a local Streamable HTTP MCP server on 127.0.0.1 with Bearer auth
 * via `@botiverse/oar/mcp` serving the 6 Machine-as-Tool workspace tools.
 */
export async function serveWorkspaceMcp(
  options: ServeWorkspaceMcpOptions,
): Promise<ServedMcpTools> {
  const tools = createWorkspaceTools(options);
  return serveMcpTools({
    name: options.name ?? "workspace",
    tools,
    instructions:
      options.instructions ??
      "Workspace tools scoped strictly to the authorized workspace directory.",
  });
}
