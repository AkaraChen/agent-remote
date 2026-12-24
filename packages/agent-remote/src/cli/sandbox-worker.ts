import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import type { HostTool, HostToolResult } from "@botiverse/oar/mcp";
import {
  probeSandboxCapabilities,
  type SandboxNetworkMode,
} from "../sandbox/index.ts";
import {
  createWorkspaceTools,
  resolveWorkspacePath,
} from "../tools/index.ts";

export type RequestedSandboxNetworkMode = SandboxNetworkMode | "auto";

export interface SandboxWorkerCliOptions {
  workspaceRoot: string;
  requestedNetworkMode: RequestedSandboxNetworkMode;
  extraDeniedPaths: string[];
}

export function parseSandboxWorkerArgs(argv: readonly string[]): SandboxWorkerCliOptions {
  let workspaceArg: string | undefined;
  let networkArg: string | undefined;
  const extraDeniedPaths: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--workspace" && i + 1 < argv.length) {
      workspaceArg = argv[i + 1];
      i += 1;
      continue;
    }
    if (token.startsWith("--workspace=")) {
      workspaceArg = token.slice("--workspace=".length);
      continue;
    }
    if (token === "--network" && i + 1 < argv.length) {
      networkArg = argv[i + 1];
      i += 1;
      continue;
    }
    if (token.startsWith("--network=")) {
      networkArg = token.slice("--network=".length);
      continue;
    }
    if (token === "--deny-path" && i + 1 < argv.length) {
      const val = argv[i + 1]!.trim();
      if (val) {
        extraDeniedPaths.push(path.resolve(val));
      }
      i += 1;
      continue;
    }
    if (token.startsWith("--deny-path=")) {
      const val = token.slice("--deny-path=".length).trim();
      if (val) {
        extraDeniedPaths.push(path.resolve(val));
      }
      continue;
    }
    throw new Error(`Unknown argument: ${token}`);
  }

  if (!workspaceArg || !workspaceArg.trim()) {
    throw new Error(
      "Missing required --workspace <absDir> argument. Usage: agent-remote __sandbox-worker --workspace <absDir> [--network <public-only|none|auto>] [--deny-path <absPath>...]",
    );
  }

  const resolvedWorkspace = path.resolve(workspaceArg.trim());
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedWorkspace);
  } catch {
    throw new Error(`Workspace directory does not exist: ${resolvedWorkspace}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${resolvedWorkspace}`);
  }
  const workspaceRoot = fs.realpathSync(resolvedWorkspace);

  const rawNetwork = (networkArg ?? "auto").trim();
  if (rawNetwork !== "public-only" && rawNetwork !== "none" && rawNetwork !== "auto") {
    throw new Error(
      `Invalid --network value "${rawNetwork}". Expected "public-only", "none", or "auto".`,
    );
  }

  return {
    workspaceRoot,
    requestedNetworkMode: rawNetwork,
    extraDeniedPaths,
  };
}

function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isSameOrWithin(ancestor: string, candidate: string): boolean {
  if (ancestor === candidate) return true;
  const prefix = ancestor.endsWith(path.sep) ? ancestor : `${ancestor}${path.sep}`;
  return candidate.startsWith(prefix);
}

function extractResult(result: HostToolResult): { isError: boolean; text: string } {
  if (typeof result === "string") {
    return { isError: false, text: result };
  }
  if (!result || typeof result !== "object") {
    return { isError: false, text: String(result ?? "") };
  }
  const isError = Boolean("isError" in result && result.isError);
  if (!("content" in result) || !Array.isArray(result.content)) {
    return { isError, text: "" };
  }
  const parts: string[] = [];
  for (const item of result.content) {
    if (
      item &&
      typeof item === "object" &&
      "type" in item &&
      item.type === "text" &&
      "text" in item
    ) {
      parts.push(String(item.text));
    }
  }
  return { isError, text: parts.join("\n") };
}

function writeNdjsonLine(payload: Record<string, unknown>): void {
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // Ignore EPIPE when parent closes stdout during shutdown
  }
}

/**
 * Hidden internal subcommand handler:
 * `agent-remote __sandbox-worker --workspace <absDir> [--network <public-only|none|auto>] [--deny-path <absPath>...]`
 *
 * Persistent session-scoped MXC sandbox worker speaking single-line NDJSON over
 * `stdin`/`stdout` (diagnostics only on `stderr`).
 */
export async function runHiddenSandboxWorker(argv: readonly string[]): Promise<number> {
  let options: SandboxWorkerCliOptions;
  try {
    options = parseSandboxWorkerArgs(argv);
  } catch (err) {
    process.stderr.write(
      `[agent-remote __sandbox-worker] ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 2;
  }

  const sessionTempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "agent-remote-sandbox-worker-"),
  );
  if (process.platform !== "win32") {
    fs.chmodSync(sessionTempDir, 0o700);
  }

  const cleanupTempDir = () => {
    try {
      fs.rmSync(sessionTempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  };

  const capabilities = probeSandboxCapabilities();
  if (!capabilities.canEnforceNoneNetwork) {
    cleanupTempDir();
    const reason =
      capabilities.publicOnlyUnavailableReason ??
      capabilities.support.reason ??
      "No supported MXC sandbox backend is available on this host.";
    process.stderr.write(
      `[agent-remote __sandbox-worker] Fail-closed: sandbox unavailable: ${reason}\n`,
    );
    return 1;
  }

  let effectiveNetworkMode: SandboxNetworkMode;
  if (options.requestedNetworkMode === "public-only") {
    if (!capabilities.canEnforcePublicOnlyNetwork) {
      cleanupTempDir();
      const reason =
        capabilities.publicOnlyUnavailableReason ??
        'Host cannot enforce "public-only" sandbox network isolation.';
      process.stderr.write(
        `[agent-remote __sandbox-worker] Fail-closed: ${reason}\n`,
      );
      return 1;
    }
    effectiveNetworkMode = "public-only";
  } else if (options.requestedNetworkMode === "none") {
    effectiveNetworkMode = "none";
  } else {
    // "auto" (or omitted): prefer "public-only", fall back to "none"
    effectiveNetworkMode = capabilities.canEnforcePublicOnlyNetwork
      ? "public-only"
      : "none";
  }

  // Build normalized denied path pairs (resolved + realpath) for defense-in-depth on file tools.
  const deniedSet = new Set<string>();
  for (const denied of options.extraDeniedPaths) {
    deniedSet.add(path.resolve(denied));
    deniedSet.add(safeRealpath(denied));
  }
  const normalizedDeniedPaths = Array.from(deniedSet);

  const tools = createWorkspaceTools({
    workspaceRoot: options.workspaceRoot,
    bashMode: "sandbox",
    sandbox: {
      networkMode: effectiveNetworkMode,
      sessionTempDir,
      extraDeniedPaths: options.extraDeniedPaths,
    },
    authorizeToolCall:
      normalizedDeniedPaths.length === 0
        ? undefined
        : async ({ toolName, input }) => {
            if (toolName === "Bash") {
              return { allowed: true };
            }
            const rawPath = typeof input.path === "string" ? input.path : undefined;
            if (!rawPath) {
              return { allowed: true };
            }
            try {
              const target = resolveWorkspacePath(options.workspaceRoot, rawPath);
              const realTarget = safeRealpath(target);
              for (const denied of normalizedDeniedPaths) {
                if (isSameOrWithin(denied, target) || isSameOrWithin(denied, realTarget)) {
                  return {
                    allowed: false,
                    reason: `EACCES: permission denied for path "${rawPath}" (blocked by --deny-path policy).`,
                  };
                }
              }
            } catch {
              // Let the tool's own WorkspacePathError handling report escape errors
            }
            return { allowed: true };
          },
  });

  const toolMap = new Map<string, HostTool>();
  for (const tool of tools) {
    toolMap.set(tool.name, tool);
  }

  const inFlightControllers = new Map<string, AbortController>();
  const inFlightPromises = new Set<Promise<void>>();
  let shuttingDown = false;

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  let resolveExit!: (code: number) => void;
  const exitPromise = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;

    for (const controller of inFlightControllers.values()) {
      try {
        controller.abort();
      } catch {
        // Ignore
      }
    }

    try {
      rl.close();
    } catch {
      // Ignore
    }

    void (async () => {
      if (inFlightPromises.size > 0) {
        await Promise.race([
          Promise.allSettled(Array.from(inFlightPromises)),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ]);
      }
      cleanupTempDir();
      resolveExit(0);
    })();
  };

  const onSignal = () => {
    shutdown();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  process.stdin.on("error", () => {
    shutdown();
  });

  const handleCall = (id: string, toolName: string, input: Record<string, unknown>) => {
    const startMs = Date.now();
    const tool = toolMap.get(toolName);
    if (!tool) {
      writeNdjsonLine({
        id,
        type: "result",
        isError: true,
        text: `Unknown tool: ${toolName}`,
        durationMs: 0,
      });
      return;
    }

    const controller = new AbortController();
    inFlightControllers.set(id, controller);

    const task = (async () => {
      try {
        const result = await tool.handler(input, { signal: controller.signal });
        if (!shuttingDown) {
          const normalized = extractResult(result);
          writeNdjsonLine({
            id,
            type: "result",
            isError: normalized.isError,
            text: normalized.text,
            durationMs: Date.now() - startMs,
          });
        }
      } catch (err) {
        if (!shuttingDown) {
          writeNdjsonLine({
            id,
            type: "result",
            isError: true,
            text: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - startMs,
          });
        }
      } finally {
        inFlightControllers.delete(id);
      }
    })();

    inFlightPromises.add(task);
    void task.finally(() => {
      inFlightPromises.delete(task);
    });
  };

  rl.on("line", (rawLine) => {
    if (shuttingDown) return;
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        process.stderr.write("[agent-remote __sandbox-worker] Ignoring non-object JSON message\n");
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch (err) {
      process.stderr.write(
        `[agent-remote __sandbox-worker] Ignoring malformed JSON line: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return;
    }

    const type = msg.type;
    if (type === "ping") {
      if (typeof msg.id === "string") {
        writeNdjsonLine({ id: msg.id, type: "pong" });
      } else {
        writeNdjsonLine({ type: "pong" });
      }
      return;
    }

    if (type === "abort") {
      if (typeof msg.id === "string") {
        const controller = inFlightControllers.get(msg.id);
        if (controller) {
          controller.abort();
        }
      }
      return;
    }

    if (type === "call") {
      const id = typeof msg.id === "string" ? msg.id : "";
      const toolName = typeof msg.tool === "string" ? msg.tool : "";
      const rawInput =
        msg.input && typeof msg.input === "object" && !Array.isArray(msg.input)
          ? (msg.input as Record<string, unknown>)
          : {};
      if (!id) {
        process.stderr.write('[agent-remote __sandbox-worker] Ignoring "call" without string id\n');
        return;
      }
      handleCall(id, toolName, rawInput);
      return;
    }

    process.stderr.write(
      `[agent-remote __sandbox-worker] Ignoring unknown message type: ${String(type)}\n`,
    );
  });

  rl.once("close", () => {
    shutdown();
  });

  // Emit ready handshake immediately once initialized and listeners are attached.
  writeNdjsonLine({
    type: "ready",
    workspaceRoot: options.workspaceRoot,
    effectiveNetworkMode,
    capabilities: {
      platform: capabilities.platform,
      backends: capabilities.backends.map((b) => b.backend),
      canEnforceNoneNetwork: capabilities.canEnforceNoneNetwork,
      canEnforcePublicOnlyNetwork: capabilities.canEnforcePublicOnlyNetwork,
      publicOnlyUnavailableReason: capabilities.publicOnlyUnavailableReason,
    },
  });

  try {
    return await exitPromise;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
