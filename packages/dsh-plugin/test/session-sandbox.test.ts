import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import {
  HOST_UNSANDBOXED_TOOLS,
  SANDBOX_TOOL_NAMES,
  SessionSandboxController,
  spawnNdjsonSandboxWorker,
  type DshAgentLike,
  type DshPluginContext,
  type DshToolDefinition,
  type SandboxCapabilitiesSummary,
} from "../src/index.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createMockAgent(sessionId: string, cwd: string) {
  const registeredTools = new Map<string, DshToolDefinition>();
  const activeRestrictions: Array<{ deny?: readonly string[]; allow?: readonly string[] }> = [];
  const preExecuteHandlers = new Set<(...args: unknown[]) => unknown>();
  const promptContexts: unknown[] = [];

  const agent: DshAgentLike = {
    session: {
      id: sessionId,
      header: { cwd },
    },
    ctx: {
      tools: {
        register(def: DshToolDefinition) {
          registeredTools.set(def.name, def);
          return () => {
            registeredTools.delete(def.name);
          };
        },
        restrict(rule) {
          activeRestrictions.push(rule);
          return () => {
            const idx = activeRestrictions.indexOf(rule);
            if (idx >= 0) activeRestrictions.splice(idx, 1);
          };
        },
      },
      on(event: string, listener: (...args: unknown[]) => unknown) {
        if (event === "tools/pre-execute") {
          preExecuteHandlers.add(listener);
          return () => {
            preExecuteHandlers.delete(listener);
          };
        }
        return () => {};
      },
      get(name: string) {
        if (name === "systemPrompt") {
          return {
            context(entry: unknown) {
              promptContexts.push(entry);
              return () => {
                const idx = promptContexts.indexOf(entry);
                if (idx >= 0) promptContexts.splice(idx, 1);
              };
            },
          };
        }
        return undefined;
      },
    },
  };

  const runPreExecute = (toolName: string) => {
    for (const handler of preExecuteHandlers) {
      const res = handler({ toolName });
      if (res) return res;
    }
    return undefined;
  };

  return {
    agent,
    registeredTools,
    activeRestrictions,
    preExecuteHandlers,
    promptContexts,
    runPreExecute,
  };
}

function createFakeWorkerScript(dir: string): string {
  const scriptPath = path.join(dir, "fake-agent-remote.sh");
  const jsPath = path.join(dir, "fake-worker.mjs");
  fs.writeFileSync(
    jsPath,
    `
import * as readline from "node:readline";
const args = process.argv.slice(2);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
process.stdout.write(JSON.stringify({ type: "ready", backend: "bubblewrap", argv: args }) + "\\n");
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.type === "call") {
    if (msg.tool === "bash" && msg.input?.command === "fail-me") {
      process.stdout.write(JSON.stringify({ type: "result", id: msg.id, ok: false, error: "exit 1" }) + "\\n");
      return;
    }
    if (msg.tool === "bash" && msg.input?.command === "hang") {
      return;
    }
    process.stdout.write(
      JSON.stringify({
        type: "result",
        id: msg.id,
        ok: true,
        content: [{ type: "text", text: JSON.stringify({ tool: msg.tool, input: msg.input, argv: args }) }],
      }) + "\\n"
    );
  }
});
`,
    "utf8",
  );
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(jsPath)} "$@"\n`,
    { encoding: "utf8", mode: 0o755 },
  );
  return scriptPath;
}

describe("SessionSandboxController", () => {
  it("denies exact 20 host tools while preserving safe built-ins, runs NDJSON worker, records audit stream, restores on disable, and handles /sandbox command", async () => {
    const dshHome = createTempDir("dsh-sandbox-home-");
    const workspaceDir = createTempDir("dsh-sandbox-ws-");
    const fakeBin = createFakeWorkerScript(createTempDir("dsh-fake-bin-"));

    const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const registeredCommands = new Map<string, Record<string, unknown>>();
    const existingAgents: DshAgentLike[] = [];

    const ctx: DshPluginContext = {
      dshHomePath: () => dshHome,
      agents: {
        list: () => existingAgents,
      },
      workingDirectory: {
        get: (session: unknown) =>
          (session as { header?: { cwd?: string } })?.header?.cwd,
      },
      commands: {
        register(cmd) {
          registeredCommands.set(String(cmd.name), cmd);
          return () => {
            registeredCommands.delete(String(cmd.name));
          };
        },
      },
      on(event, listener) {
        let set = eventListeners.get(event);
        if (!set) {
          set = new Set();
          eventListeners.set(event, set);
        }
        set.add(listener);
        return () => {
          set?.delete(listener);
        };
      },
    };

    const caps: SandboxCapabilitiesSummary = {
      canEnforceNoneNetwork: true,
      canEnforcePublicOnlyNetwork: true,
      backends: [{ backend: "bubblewrap" }],
      publicOnlyUnavailableReason: null,
    };

    const controller = new SessionSandboxController({
      ctx,
      dshHome,
      ensureBinary: async () => fakeBin,
      getCapabilities: () => caps,
      workerFactory: spawnNdjsonSandboxWorker,
    });
    controller.init();

    try {
      expect(HOST_UNSANDBOXED_TOOLS).toHaveLength(20);
      expect(registeredCommands.has("sandbox")).toBe(true);

      const mockAgent = createMockAgent("sess-1", workspaceDir);
      // Emit agent/created event
      for (const fn of eventListeners.get("agent/created") ?? []) {
        fn({ agent: mockAgent.agent });
      }

      // Disabled by default
      const initial = controller.getState("sess-1");
      expect(initial.enabled).toBe(false);
      expect(mockAgent.activeRestrictions).toHaveLength(0);
      expect(mockAgent.registeredTools.size).toBe(0);

      // Enable sandbox for sess-1
      const enabledState = await controller.setState("sess-1", { enabled: true });
      expect(enabledState.enabled).toBe(true);
      expect(enabledState.effectiveNetworkMode).toBe("public-only");
      expect(enabledState.workspacePath).toBe(workspaceDir);

      // Persistence file created with 0600
      const persistPath = controller.getPersistenceFilePath();
      expect(fs.existsSync(persistPath)).toBe(true);
      if (process.platform !== "win32") {
        expect(fs.statSync(persistPath).mode & 0o777).toBe(0o600);
      }

      // 1. Exact 20 unsandboxed host tools denied via restrict()
      expect(mockAgent.activeRestrictions).toHaveLength(1);
      expect(mockAgent.activeRestrictions[0]!.deny).toEqual([...HOST_UNSANDBOXED_TOOLS]);

      // Safe built-in tools MUST NOT be in deny list
      const denySet = new Set(mockAgent.activeRestrictions[0]!.deny);
      for (const safeTool of [
        "web_search",
        "web_fetch",
        "ask_user_question",
        "skill",
        "exit_plan_mode",
        "present",
        "get_goal",
        "create_goal",
        "update_goal",
        "team_send",
      ]) {
        expect(denySet.has(safeTool)).toBe(false);
      }

      // 2. tools/pre-execute fallback interceptor denies host tools & allows safe tools
      expect(mockAgent.runPreExecute("bash")).toEqual({
        kind: "deny",
        reason: "Session sandbox is active; use sandbox_* tools instead.",
      });
      expect(mockAgent.runPreExecute("read")).toEqual({
        kind: "deny",
        reason: "Session sandbox is active; use sandbox_* tools instead.",
      });
      expect(mockAgent.runPreExecute("web_search")).toBeUndefined();
      expect(mockAgent.runPreExecute("web_fetch")).toBeUndefined();
      expect(mockAgent.runPreExecute("ask_user_question")).toBeUndefined();
      expect(mockAgent.runPreExecute("skill")).toBeUndefined();

      // 3. All 6 sandbox_* tools registered with valid ToolDefinition shape
      expect([...mockAgent.registeredTools.keys()].sort()).toEqual(
        [...SANDBOX_TOOL_NAMES].sort(),
      );
      for (const toolName of SANDBOX_TOOL_NAMES) {
        const def = mockAgent.registeredTools.get(toolName)!;
        expect(def.name).toBe(toolName);
        expect(typeof def.description).toBe("string");
        expect(def.parameters).toBeDefined();
        expect(typeof def.output.render).toBe("function");
        expect(typeof def.execute).toBe("function");
      }

      // 4. System prompt context injected
      expect(mockAgent.promptContexts).toHaveLength(1);

      // 5. Drive real NDJSON worker through sandbox_bash and sandbox_read
      const bashTool = mockAgent.registeredTools.get("sandbox_bash")!;
      const bashRes = await bashTool.execute({ command: "echo hi" });
      expect(bashRes.isError).toBe(false);
      const parsedBash = JSON.parse(bashRes.text) as {
        tool: string;
        input: { command: string };
        argv: string[];
      };
      expect(parsedBash.tool).toBe("bash");
      expect(parsedBash.input).toEqual({ command: "echo hi" });
      expect(parsedBash.argv).toEqual([
        "__sandbox-worker",
        "--workspace",
        workspaceDir,
        "--network",
        "public-only",
        "--deny-path",
        path.join(dshHome, ".credentials.yaml"),
        "--deny-path",
        path.join(dshHome, "agent-remote"),
      ]);

      // Error call recorded as status="error"
      const failRes = await bashTool.execute({ command: "fail-me" });
      expect(failRes.isError).toBe(true);
      expect(failRes.text).toBe("exit 1");

      // Abort signal sends abort and returns cleanly
      const abortController = new AbortController();
      const hangPromise = bashTool.execute(
        { command: "hang" },
        { signal: abortController.signal },
      );
      setTimeout(() => abortController.abort(), 30);
      const abortRes = await hangPromise;
      expect(abortRes.isError).toBe(true);
      expect(abortRes.text).toContain("aborted");

      // Audit stream recorded denied + ok + error events
      const stateWithAudit = controller.getState("sess-1");
      expect(stateWithAudit.backend).toBe("bubblewrap");
      expect(stateWithAudit.workerStatus).toBe("running");
      expect(stateWithAudit.auditEvents.length).toBeGreaterThanOrEqual(4);
      expect(stateWithAudit.auditEvents.some((e) => e.status === "denied" && e.tool === "bash")).toBe(true);
      expect(stateWithAudit.auditEvents.some((e) => e.status === "ok" && e.tool === "sandbox_bash")).toBe(true);
      expect(stateWithAudit.auditEvents.some((e) => e.status === "error" && e.tool === "sandbox_bash")).toBe(true);

      // Clear audit
      const cleared = controller.clearAudit("sess-1");
      expect(cleared.auditEvents).toEqual([]);

      // 6. /sandbox slash command switches network mode and toggles off/on
      const sandboxCmd = registeredCommands.get("sandbox")! as {
        execute: (args: unknown, ctx: unknown) => Promise<{ text: string; state: { enabled: boolean; effectiveNetworkMode: string } }>;
      };
      const noneRes = await sandboxCmd.execute("none", { sessionId: "sess-1" });
      expect(noneRes.state.enabled).toBe(true);
      expect(noneRes.state.effectiveNetworkMode).toBe("none");

      const offRes = await sandboxCmd.execute("off", { sessionId: "sess-1" });
      expect(offRes.state.enabled).toBe(false);

      // Native tools fully restored when disabled!
      expect(mockAgent.activeRestrictions).toHaveLength(0);
      expect(mockAgent.registeredTools.size).toBe(0);
      expect(mockAgent.preExecuteHandlers.size).toBe(0);
      expect(mockAgent.promptContexts).toHaveLength(0);
      expect(controller.getState("sess-1").workerStatus).toBe("idle");

      // Toggle back on via bare `/sandbox`
      const toggleOnRes = await sandboxCmd.execute("", { sessionId: "sess-1" });
      expect(toggleOnRes.state.enabled).toBe(true);
      expect(mockAgent.activeRestrictions).toHaveLength(1);
      expect(mockAgent.registeredTools.size).toBe(6);
    } finally {
      await controller.dispose();
    }
  });

  it("falls back to effectiveNetworkMode='none' when canEnforcePublicOnlyNetwork is false", async () => {
    const dshHome = createTempDir("dsh-sandbox-fallback-");
    const controller = new SessionSandboxController({
      ctx: {},
      dshHome,
      ensureBinary: async () => "/bin/false",
      getCapabilities: () => ({
        canEnforceNoneNetwork: true,
        canEnforcePublicOnlyNetwork: false,
        backends: [{ backend: "bubblewrap" }],
        publicOnlyUnavailableReason: "slirp4netns is not installed",
      }),
    });
    controller.init();
    try {
      const state = await controller.setState("sess-fallback", {
        enabled: true,
        networkMode: "public-only",
      });
      expect(state.enabled).toBe(true);
      expect(state.effectiveNetworkMode).toBe("none");
      expect(state.canEnforcePublicOnlyNetwork).toBe(false);
      expect(state.publicOnlyUnavailableReason).toContain("slirp4netns");
    } finally {
      await controller.dispose();
    }
  });
});
