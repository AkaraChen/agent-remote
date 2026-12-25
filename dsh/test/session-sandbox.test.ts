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
  type DshCommandInvocation,
  type DshCommandResult,
  type DshPluginContext,
  type DshToolDefinition,
  type SandboxCapabilitiesSummary,
  type SandboxWorkerFactory,
} from "../src/index.ts";

const AGENT_REMOTE_CLI_ENTRY = path.resolve(
  import.meta.dirname,
  "../../agent-remote/src/cli/index.ts",
);

const ALLOWED_DSH_JSON_SCHEMA_KEYS = new Set([
  "type",
  "oneOf",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "description",
  "title",
  "default",
  "examples",
]);

function assertSupportedDshJsonSchema(schema: unknown, label: string): void {
  expect(schema && typeof schema === "object" && !Array.isArray(schema)).toBe(true);
  const obj = schema as Record<string, unknown>;
  expect("_zod" in obj).toBe(false);
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_DSH_JSON_SCHEMA_KEYS.has(key)) {
      throw new Error(`Unsupported JSON Schema keyword "${key}" in ${label}`);
    }
  }
  if (obj.properties && typeof obj.properties === "object") {
    for (const [propName, propSchema] of Object.entries(
      obj.properties as Record<string, unknown>,
    )) {
      assertSupportedDshJsonSchema(propSchema, `${label}.properties.${propName}`);
    }
  }
  if (obj.items !== undefined) {
    assertSupportedDshJsonSchema(obj.items, `${label}.items`);
  }
  if (Array.isArray(obj.oneOf)) {
    for (let i = 0; i < obj.oneOf.length; i++) {
      assertSupportedDshJsonSchema(obj.oneOf[i], `${label}.oneOf[${i}]`);
    }
  }
}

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
  const preExecuteHandlers = new Set<
    (exec: unknown, next: () => Promise<unknown>) => Promise<unknown> | unknown
  >();
  const promptContexts: Array<{
    name: string;
    order: number;
    text: string | (() => string);
  }> = [];

  const agent: DshAgentLike = {
    session: {
      id: sessionId,
      header: { cwd },
    },
    ctx: {
      tools: {
        register(def: DshToolDefinition) {
          assertSupportedDshJsonSchema(def.parameters, `${def.name}.parameters`);
          assertSupportedDshJsonSchema(def.output.schema, `${def.name}.output.schema`);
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
          const typed = listener as (
            exec: unknown,
            next: () => Promise<unknown>,
          ) => Promise<unknown> | unknown;
          preExecuteHandlers.add(typed);
          return () => {
            preExecuteHandlers.delete(typed);
          };
        }
        return () => {};
      },
      get(name: string) {
        if (name === "systemPrompt") {
          return {
            getContextOrder(ctxName: string) {
              return ctxName === "SANDBOX_POLICY" ? 60 : 50;
            },
            context(entry: {
              name: string;
              order: number;
              text: string | (() => string);
            }) {
              if (!Number.isFinite(entry.order)) {
                throw new TypeError(
                  `prompt context "${entry.name}" order must be a finite number`,
                );
              }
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

  /**
   * Simulates real Cordis `@mode waterfall` dispatch for `tools/pre-execute`.
   */
  const runPreExecuteWaterfall = async (toolName: string) => {
    let nextCalled = false;
    const handlers = [...preExecuteHandlers];
    const dispatch = async (idx: number): Promise<unknown> => {
      if (idx >= handlers.length) {
        nextCalled = true;
        return { kind: "allow", fromNext: true };
      }
      return await handlers[idx]!({ toolName }, () => dispatch(idx + 1));
    };
    const decision = await dispatch(0);
    return { decision, nextCalled };
  };

  return {
    agent,
    registeredTools,
    activeRestrictions,
    preExecuteHandlers,
    promptContexts,
    runPreExecuteWaterfall,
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
process.stdout.write(JSON.stringify({
  type: "ready",
  workspaceRoot: args[2] || "",
  effectiveNetworkMode: "public-only",
  capabilities: { backends: ["bubblewrap"] }
}) + "\\n");
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.type === "call") {
    if (msg.tool === "Bash" && msg.input?.command === "fail-me") {
      process.stdout.write(JSON.stringify({ type: "result", id: msg.id, isError: true, text: "exit 1" }) + "\\n");
      return;
    }
    if (msg.tool === "Bash" && msg.input?.command === "hang") {
      return;
    }
    process.stdout.write(
      JSON.stringify({
        type: "result",
        id: msg.id,
        isError: false,
        text: JSON.stringify({ tool: msg.tool, input: msg.input, argv: args }),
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

describe("SessionSandboxController (strict DSH contracts)", () => {
  it("denies exact 20 host tools, preserves safe tools via waterfall next(), uses strict JSON Schema & 2-arg render, discovers live agents via agents.get(), handles /sandbox, and cleans up on agent/disposed", async () => {
    const dshHome = createTempDir("dsh-sandbox-home-");
    const workspaceDir = createTempDir("dsh-sandbox-ws-");
    const fakeBin = createFakeWorkerScript(createTempDir("dsh-fake-bin-"));

    const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const registeredCommands = new Map<
      string,
      {
        name: string;
        description: string;
        input: { hint: string };
        handler: (inv: DshCommandInvocation) => Promise<DshCommandResult> | DshCommandResult;
      }
    >();
    const liveAgentsMap = new Map<string, DshAgentLike>();

    const ctx: DshPluginContext = {
      dshHomePath: () => dshHome,
      agents: {
        list: () => [],
        get: (sessionId: string) => liveAgentsMap.get(sessionId),
      },
      workingDirectory: {
        get: (session: unknown) =>
          (session as { header?: { cwd?: string } })?.header?.cwd,
      },
      commands: {
        register(cmd) {
          expect(cmd.input?.hint).toBeTruthy();
          expect("execute" in cmd).toBe(false);
          registeredCommands.set(cmd.name, cmd);
          return () => {
            registeredCommands.delete(cmd.name);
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

      // Simulate an already-open session discovered lazily via `agents.get(sessionId)`
      const mockAgent = createMockAgent("sess-1", workspaceDir);
      liveAgentsMap.set("sess-1", mockAgent.agent);

      // Disabled by default
      const initial = controller.getState("sess-1");
      expect(initial.enabled).toBe(false);
      expect(initial.workspacePath).toBe(workspaceDir);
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

      // 2. Waterfall tools/pre-execute denies host tools without calling next(),
      //    and MUST call next() for allowed tools (never returning undefined)
      const bashDecision = await mockAgent.runPreExecuteWaterfall("bash");
      expect(bashDecision.nextCalled).toBe(false);
      expect(bashDecision.decision).toEqual({
        kind: "deny",
        reason: "Session sandbox is active; use sandbox_* tools instead.",
      });

      const webSearchDecision = await mockAgent.runPreExecuteWaterfall("web_search");
      expect(webSearchDecision.nextCalled).toBe(true);
      expect(webSearchDecision.decision).toEqual({ kind: "allow", fromNext: true });

      const sandboxBashDecision = await mockAgent.runPreExecuteWaterfall("sandbox_bash");
      expect(sandboxBashDecision.nextCalled).toBe(true);
      expect(sandboxBashDecision.decision).toEqual({ kind: "allow", fromNext: true });

      // 3. All 6 sandbox_* tools registered with strict JSON Schema & 2-arg render -> ContentBlock[]
      expect([...mockAgent.registeredTools.keys()].sort()).toEqual(
        [...SANDBOX_TOOL_NAMES].sort(),
      );
      for (const toolName of SANDBOX_TOOL_NAMES) {
        const def = mockAgent.registeredTools.get(toolName)!;
        const rendered = def.output.render({}, { text: "ok" });
        expect(rendered).toEqual([{ type: "text", text: "ok" }]);
      }

      // 4. System prompt context injected with real `{ name, order, text }` shape
      expect(mockAgent.promptContexts).toHaveLength(1);
      expect(mockAgent.promptContexts[0]!.name).toBe("agent-remote:session-sandbox");
      expect(mockAgent.promptContexts[0]!.order).toBe(61);
      const promptText =
        typeof mockAgent.promptContexts[0]!.text === "function"
          ? mockAgent.promptContexts[0]!.text()
          : mockAgent.promptContexts[0]!.text;
      expect(promptText).toContain(workspaceDir);

      // 5. Drive NDJSON worker with PascalCase tool name ("Bash") & `capabilities.backends` ready frame
      const bashTool = mockAgent.registeredTools.get("sandbox_bash")!;
      const bashRes = await bashTool.execute({ command: "echo hi" });
      expect(bashRes.isError).toBe(false);
      const parsedBash = JSON.parse(bashRes.text) as {
        tool: string;
        input: { command: string };
        argv: string[];
      };
      expect(parsedBash.tool).toBe("Bash");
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

      // Audit stream recorded denied + ok + error events, and backend extracted from capabilities.backends[0]
      const stateWithAudit = controller.getState("sess-1");
      expect(stateWithAudit.backend).toBe("bubblewrap");
      expect(stateWithAudit.workerStatus).toBe("running");
      expect(stateWithAudit.auditEvents.length).toBeGreaterThanOrEqual(4);

      const cleared = controller.clearAudit("sess-1");
      expect(cleared.auditEvents).toEqual([]);

      // 6. Real `/sandbox` command invocation `{ commandId, agent, rawInput } -> { kind, text }`
      const sandboxCmd = registeredCommands.get("sandbox")!;
      const noneRes = await sandboxCmd.handler({
        commandId: "sandbox",
        agent: mockAgent.agent,
        rawInput: "none",
      });
      expect(noneRes.kind).toBe("success");
      expect(controller.getState("sess-1").effectiveNetworkMode).toBe("none");

      const badRes = await sandboxCmd.handler({
        commandId: "sandbox",
        agent: mockAgent.agent,
        rawInput: "bogus-flag",
      });
      expect(badRes.kind).toBe("error");

      const offRes = await sandboxCmd.handler({
        commandId: "sandbox",
        agent: mockAgent.agent,
        rawInput: "off",
      });
      expect(offRes.kind).toBe("success");
      expect(mockAgent.activeRestrictions).toHaveLength(0);
      expect(mockAgent.registeredTools.size).toBe(0);
      expect(mockAgent.preExecuteHandlers.size).toBe(0);
      expect(mockAgent.promptContexts).toHaveLength(0);
      expect(controller.getState("sess-1").workerStatus).toBe("idle");

      // Toggle back on then verify `agent/disposed` cleans up
      const toggleOnRes = await sandboxCmd.handler({
        commandId: "sandbox",
        agent: mockAgent.agent,
        rawInput: "",
      });
      expect(toggleOnRes.kind).toBe("success");
      expect(mockAgent.registeredTools.size).toBe(6);

      for (const fn of eventListeners.get("agent/disposed") ?? []) {
        fn({ agent: mockAgent.agent });
      }
      expect(mockAgent.activeRestrictions).toHaveLength(0);
      expect(mockAgent.registeredTools.size).toBe(0);
      expect(mockAgent.promptContexts).toHaveLength(0);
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

  it("runs real Stage 12A `agent-remote __sandbox-worker` end-to-end (Write -> Read -> Edit -> Glob -> Grep -> Bash + --deny-path) without fake workerFactory", async () => {
    expect(fs.existsSync(AGENT_REMOTE_CLI_ENTRY)).toBe(true);

    const dshHome = createTempDir("dsh-real-worker-home-");
    const workspaceDir = createTempDir("dsh-real-worker-ws-");
    const shimDir = createTempDir("dsh-real-worker-shim-");
    const cliWrapper = path.join(shimDir, "agent-remote-cli.sh");
    fs.writeFileSync(
      cliWrapper,
      `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(AGENT_REMOTE_CLI_ENTRY)} "$@"\n`,
      { encoding: "utf8", mode: 0o755 },
    );

    const secretFile = path.join(dshHome, ".credentials.yaml");
    fs.writeFileSync(secretFile, "secret_token: TOP_SECRET_12345\n", {
      encoding: "utf8",
      mode: 0o600,
    });

    const mockAgent = createMockAgent("sess-real", workspaceDir);
    const ctx: DshPluginContext = {
      dshHomePath: () => dshHome,
      agents: {
        list: () => [mockAgent.agent],
        get: (id: string) => (id === "sess-real" ? mockAgent.agent : undefined),
      },
      workingDirectory: {
        get: () => workspaceDir,
      },
    };

    const controller = new SessionSandboxController({
      ctx,
      dshHome,
      ensureBinary: async () => cliWrapper,
      getCapabilities: () => ({
        canEnforceNoneNetwork: true,
        canEnforcePublicOnlyNetwork: false,
        backends: [{ backend: "bubblewrap" }],
        publicOnlyUnavailableReason: null,
      }),
      // Intentionally omit `workerFactory` -> uses real `spawnNdjsonSandboxWorker`!
    });
    controller.init();

    try {
      await controller.setState("sess-real", {
        enabled: true,
        networkMode: "none",
      });

      const writeTool = mockAgent.registeredTools.get("sandbox_write")!;
      const readTool = mockAgent.registeredTools.get("sandbox_read")!;
      const editTool = mockAgent.registeredTools.get("sandbox_edit")!;
      const globTool = mockAgent.registeredTools.get("sandbox_glob")!;
      const grepTool = mockAgent.registeredTools.get("sandbox_grep")!;
      const bashTool = mockAgent.registeredTools.get("sandbox_bash")!;

      const writeRes = await writeTool.execute({
        path: "hello.txt",
        content: "stage12-e2e-marker\nsecond-line\n",
      });
      expect(writeRes.isError).toBe(false);

      const readRes = await readTool.execute({ path: "hello.txt" });
      expect(readRes.isError).toBe(false);
      expect(readRes.text).toContain("stage12-e2e-marker");

      const editRes = await editTool.execute({
        path: "hello.txt",
        oldString: "second-line",
        newString: "edited-line",
      });
      expect(editRes.isError).toBe(false);

      const globRes = await globTool.execute({ pattern: "*.txt" });
      expect(globRes.isError).toBe(false);
      expect(globRes.text).toContain("hello.txt");

      const grepRes = await grepTool.execute({ pattern: "edited-line" });
      expect(grepRes.isError).toBe(false);
      expect(grepRes.text).toContain("edited-line");

      const bashRes = await bashTool.execute({ command: "cat hello.txt" });
      expect(bashRes.isError).toBe(false);
      expect(bashRes.text).toContain("stage12-e2e-marker");
      expect(bashRes.text).toContain("edited-line");

      // Verify --deny-path hides `$DSH_HOME/.credentials.yaml` inside MXC bubblewrap
      const secretProbe = await bashTool.execute({
        command: `cat ${JSON.stringify(secretFile)} 2>&1 || true`,
      });
      expect(secretProbe.text).not.toContain("TOP_SECRET_12345");

      const finalState = controller.getState("sess-real");
      expect(finalState.backend).toBe("bubblewrap");
      expect(finalState.workerStatus).toBe("running");
      expect(finalState.auditEvents.length).toBeGreaterThanOrEqual(7);
    } finally {
      await controller.dispose();
    }
  }, 30_000);

  it("disabling global sandboxFeatureEnabled immediately stops active workers, restores native tools, and blocks /sandbox on", async () => {
    const dshHome = createTempDir("dsh-sandbox-feature-");
    const workspaceDir = createTempDir("dsh-sandbox-feature-ws-");
    const mockAgent = createMockAgent("sess-global-off", workspaceDir);

    let disposedWorkers = 0;
    const workerFactory: SandboxWorkerFactory = () => ({
      backend: "bubblewrap",
      status: "running",
      async call(tool: string) {
        return { text: `ok:${tool}`, isError: false };
      },
      async dispose() {
        disposedWorkers += 1;
      },
    });

    const ctx: DshPluginContext = {
      dshHome,
      agents: {
        list: () => [mockAgent.agent],
        get: (id) => (id === "sess-global-off" ? mockAgent.agent : undefined),
      },
    };

    const controller = new SessionSandboxController({
      ctx,
      dshHome,
      ensureBinary: async () => "/fake/agent-remote",
      getCapabilities: () => ({
        canEnforceNoneNetwork: true,
        canEnforcePublicOnlyNetwork: false,
      }),
      workerFactory,
      initialFeatureEnabled: true,
    });
    controller.init();

    try {
      // Enable session sandbox and trigger worker creation
      await controller.setState("sess-global-off", { enabled: true });
      expect(mockAgent.registeredTools.has("sandbox_bash")).toBe(true);
      expect(mockAgent.activeRestrictions.length).toBe(1);
      await mockAgent.registeredTools.get("sandbox_bash")!.execute({ command: "echo hi" });

      // Turn global feature switch OFF
      await controller.setFeatureEnabled(false);

      expect(controller.isFeatureEnabled()).toBe(false);
      expect(disposedWorkers).toBe(1);
      expect(controller.getState("sess-global-off").enabled).toBe(false);
      expect(mockAgent.registeredTools.size).toBe(0);
      expect(mockAgent.activeRestrictions.length).toBe(0);

      // `/sandbox on` is blocked when global feature is disabled
      const cmdRes = await controller.handleSlashCommand({
        agent: mockAgent.agent,
        rawInput: "on",
      });
      expect(cmdRes.kind).toBe("error");
      expect(cmdRes.text).toContain("disabled");

      // Re-enabling allows `/sandbox on` again
      await controller.setFeatureEnabled(true);
      const reenableRes = await controller.handleSlashCommand({
        agent: mockAgent.agent,
        rawInput: "on",
      });
      expect(reenableRes.kind).toBe("success");
      expect(controller.getState("sess-global-off").enabled).toBe(true);
    } finally {
      await controller.dispose();
    }
  });
});
