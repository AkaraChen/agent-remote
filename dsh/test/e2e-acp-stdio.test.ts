import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { afterEach, describe, expect, it } from "bun:test";
import {
  ACP_ADAPTER_NAMESPACE,
  ACP_ADAPTER_PACKAGE,
  PLUGIN_ID,
  buildManagedAcpEntries,
  createAgentRemotePlugin,
  type AcpAdapterAgentEntry,
  type CordisEntryLike,
  type DshPluginContext,
  type SubagentProvider,
} from "../src/index.ts";
import { LocalServerManager } from "../src/host/local-server.ts";

const COMPILED_BIN = path.resolve(
  import.meta.dirname,
  "../../agent-remote/dist/agent-remote",
);

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Failed to allocate port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Deterministic fake `claude` CLI executable on PATH speaking Claude Code's
 * stream-json protocol so `agent-remote local` and `agent-remote connect`
 * complete real stdio ACP v1 end-to-end without external LLM network calls.
 */
function createFakeClaudeBin(dir: string): string {
  const scriptPath = path.join(dir, "claude");
  const script = `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  console.log("2.1.320 (Claude Code)");
  process.exit(0);
}

function readFlag(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

const activeModel = readFlag("--model") ?? "sonnet";
const activeEffort = readFlag("--effort") ?? null;

const readline = await import("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const sessionId = "fake-claude-session-1";

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

let initSent = false;
function ensureInit() {
  if (initSent) return;
  initSent = true;
  send({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    cwd: process.cwd(),
    tools: [],
    mcp_servers: [],
    model: activeModel,
    permissionMode: "default",
  });
}

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    continue;
  }

  if (msg.type === "control_request") {
    const subtype = msg.request?.subtype;
    if (subtype === "list_models") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: {
            models: [
              {
                value: "sonnet",
                displayName: "Claude Sonnet",
                resolvedModel: "claude-sonnet-4-6",
                supportedEffortLevels: ["low", "medium", "high"],
              },
              {
                value: "opus",
                displayName: "Claude Opus",
                resolvedModel: "claude-opus-4-6",
                supportedEffortLevels: ["low", "medium", "high", "max"],
              },
              {
                value: "haiku",
                displayName: "Claude Haiku",
                resolvedModel: "claude-haiku-4-5",
              },
            ],
          },
        },
      });
      continue;
    }
    if (subtype === "get_settings") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: {
            applied: {
              model: activeModel,
              effort: activeEffort,
            },
          },
        },
      });
      continue;
    }
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: msg.request_id,
        response: {},
      },
    });
    ensureInit();
    continue;
  }

  if (msg.type === "user") {
    ensureInit();
    const content = msg.message?.content;
    let promptText = "";
    if (typeof content === "string") {
      promptText = content;
    } else if (Array.isArray(content)) {
      promptText = content
        .filter((c) => c && c.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("");
    }
    const suffix = promptText.startsWith("echo-config:")
      ? "[model=" + activeModel + ",effort=" + (activeEffort ?? "none") + "]"
      : "";
    const reply = "dsh-acp-ok:" + promptText + suffix;
    send({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_test_1",
        type: "message",
        role: "assistant",
        model: activeModel,
        content: [{ type: "text", text: reply }],
        stop_reason: "end_turn",
      },
    });
    send({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: sessionId,
      result: reply,
      duration_ms: 1,
      num_turns: 1,
    });
  }
}
`;
  fs.writeFileSync(scriptPath, script, { encoding: "utf8", mode: 0o755 });
  return scriptPath;
}

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

class StdioAcpClient {
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (res: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  public readonly updates: Array<Record<string, unknown>> = [];
  public readonly stderrLines: string[] = [];

  constructor(private readonly child: ReturnType<typeof spawn>) {
    const rl = readline.createInterface({
      input: child.stdout!,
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
          this.sendRaw({
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome: { outcome: "selected", optionId: "allow_once" } },
          });
        }
        return;
      }

      if (msg.method === "session/update" && msg.params) {
        this.updates.push(msg.params);
        return;
      }

      if (msg.id !== undefined && typeof msg.id === "number") {
        const waiter = this.pending.get(msg.id);
        if (waiter) {
          this.pending.delete(msg.id);
          if (msg.error) {
            waiter.reject(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
          } else {
            waiter.resolve(msg.result ?? {});
          }
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrLines.push(chunk.toString("utf8"));
    });
  }

  private sendRaw(obj: JsonRpcMessage): void {
    this.child.stdin!.write(`${JSON.stringify(obj)}\n`);
  }

  request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `ACP request "${method}" timed out. stderr:\n${this.stderrLines.join("")}`,
          ),
        );
      }, 20_000);
      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }
}

async function runRawEntryAcpRoundTrip(
  entry: AcpAdapterAgentEntry,
  workspaceDir: string,
  promptText: string,
  extraPathDir?: string,
  configUpdates?: ReadonlyArray<{ configId: string; value: string }>,
): Promise<{
  text: string;
  initialConfigOptions?: Array<Record<string, unknown>>;
  finalConfigOptions?: Array<Record<string, unknown>>;
}> {
  const child = spawn(entry.command, entry.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      // Pass RAW entry.env with ZERO placeholder expansion (exactly like @zaimokuza/dsh-acp-adapter!)
      ...entry.env,
      ...(extraPathDir
        ? { PATH: `${extraPathDir}${path.delimiter}${process.env.PATH ?? ""}` }
        : {}),
    },
  });

  const client = new StdioAcpClient(child);
  try {
    const initRes = await client.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "dsh-plugin-e2e", version: "0.1.0" },
      clientCapabilities: {},
    });
    expect(initRes.protocolVersion).toBe(1);

    const newSessionRes = await client.request("session/new", {
      cwd: workspaceDir,
      mcpServers: [],
    });
    const sessionId = String(newSessionRes.sessionId ?? "");
    expect(sessionId.length).toBeGreaterThan(0);

    const initialConfigOptions = Array.isArray(newSessionRes.configOptions)
      ? (newSessionRes.configOptions as Array<Record<string, unknown>>)
      : undefined;

    let finalConfigOptions = initialConfigOptions;
    if (configUpdates) {
      for (const update of configUpdates) {
        const setRes = await client.request("session/set_config_option", {
          sessionId,
          configId: update.configId,
          value: update.value,
        });
        finalConfigOptions = Array.isArray(setRes.configOptions)
          ? (setRes.configOptions as Array<Record<string, unknown>>)
          : undefined;
      }
    }

    const promptRes = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: promptText }],
    });
    expect(promptRes.stopReason).toBe("end_turn");

    const textChunks = client.updates
      .map(
        (u) =>
          u.update as
            | { sessionUpdate?: string; content?: { type?: string; text?: string } }
            | undefined,
      )
      .filter(
        (u) =>
          u?.sessionUpdate === "agent_message_chunk" &&
          u?.content?.type === "text" &&
          typeof u?.content?.text === "string",
      )
      .map((u) => u!.content!.text!);

    return {
      text: textChunks.join(""),
      initialConfigOptions,
      finalConfigOptions,
    };
  } finally {
    child.stdin?.end();
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Synced ACP entry & SubagentProvider stdio E2E", () => {
  it("consumes synced local { command, args, env } directly over stdio ACP v1 AND executes real SubagentProvider.start()", async () => {
    expect(fs.existsSync(COMPILED_BIN)).toBe(true);

    const dshHome = createTempDir("dsh-acp-stdio-home-");
    const fakeBinDir = createTempDir("dsh-acp-fake-bin-");
    const workspaceDir = createTempDir("dsh-acp-workspace-");
    createFakeClaudeBin(fakeBinDir);

    const acpEntry: CordisEntryLike = {
      id: ACP_ADAPTER_NAMESPACE,
      options: { id: ACP_ADAPTER_NAMESPACE, name: ACP_ADAPTER_PACKAGE, config: {} },
    };
    const ownEntry: CordisEntryLike = {
      id: PLUGIN_ID,
      options: { id: PLUGIN_ID, name: PLUGIN_ID, config: {} },
    };
    const subagentProviders = new Map<string, SubagentProvider>();

    const ctx: DshPluginContext = {
      dshHomePath: () => dshHome,
      fiber: { entry: ownEntry },
      configEditor: {
        entries: () => [ownEntry, acpEntry],
        edit<T = Record<string, unknown>>(entry: CordisEntryLike, updater: (c: T) => T) {
          entry.options.config = structuredClone(
            updater(structuredClone((entry.options.config ?? {}) as T)),
          ) as Record<string, unknown>;
        },
      },
      subagents: {
        registerProvider(provider) {
          subagentProviders.set(provider.name, provider);
          return () => subagentProviders.delete(provider.name);
        },
      },
      subprocess: {
        spawn(spec) {
          expect(Array.isArray(spec.argv)).toBe(true);
          expect(spec.stdio).toEqual({
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
          });
          expect(spec.graceMs).toBe(3_000);
          const [cmd, ...args] = spec.argv;
          const child = spawn(cmd!, args, {
            cwd: spec.cwd,
            env: {
              ...spec.env,
              PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
            },
            stdio: ["pipe", "pipe", "pipe"],
          });
          const done = new Promise<{ exitCode: number | null; signal: string | null }>(
            (resolve, reject) => {
              child.once("error", reject);
              child.once("exit", (exitCode, signal) => {
                resolve({ exitCode: exitCode ?? null, signal: signal ?? null });
              });
            },
          );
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
        },
      },
    };

    const plugin = await createAgentRemotePlugin(ctx, {
      initialConfig: {
        binaryPath: COMPILED_BIN,
        localServer: {
          enabled: false,
          baseIp: "127.0.0.1",
          sshPort: 2222,
          webPort: 3000,
          exposeLocalRuntime: true,
          localTools: "client",
          preferSandboxPlacement: false,
        },
      },
      autoStart: false,
    });

    try {
      await plugin.binaryManager.ensureBinary();
      const entries = buildManagedAcpEntries({
        binaryPath: COMPILED_BIN,
        localConfig: {
          enabled: false,
          baseIp: "127.0.0.1",
          sshPort: 2222,
          webPort: 3000,
          exposeLocalRuntime: true,
          localTools: "client",
          preferSandboxPlacement: false,
        },
        localState: {
          status: "stopped",
          pid: null,
          webUrl: null,
          sshAddress: null,
          sshFingerprint: null,
          initialAdminPassword: null,
          error: null,
          sandboxAvailable: false,
          agents: [
            {
              id: "claude",
              name: "Claude Code",
              installed: true,
              via: "executable",
              version: "2.0.0",
              agentPlacement: ["outside"],
            },
          ],
        },
        localDataDir: plugin.localServerManager.getDataDir(),
        remoteCards: [],
        getCardClientConfigPath: (id) =>
          plugin.remoteServersManager.getCardClientConfigPath(id),
      });

      await plugin.acpSync.sync(entries);

      const syncedAcp = acpEntry.options.config as {
        agents: Record<string, AcpAdapterAgentEntry>;
      };
      expect(syncedAcp.agents["ar-local-claude"]).toBeUndefined();
      const entry = plugin.acpSync.getEntries()["ar-local-claude"]!;
      expect(entry).toBeDefined();
      expect(entry.catalogId).toBe("claude-acp");
      expect("runtime" in entry).toBe(false);

      // 1. Direct stdio ACP v1 using the local provider entry
      const localRoundTrip = await runRawEntryAcpRoundTrip(
        entry,
        workspaceDir,
        "hello-dsh-local",
        fakeBinDir,
      );
      expect(localRoundTrip.text).toContain("dsh-acp-ok:hello-dsh-local");
      expect(localRoundTrip.initialConfigOptions).toBeDefined();
      expect(localRoundTrip.initialConfigOptions?.map((o) => o.id)).toEqual([
        "model",
        "reasoning_effort",
        "workspace_tools",
      ]);

      // 2. Real SubagentProvider.start() end-to-end with ContentBlock[] prompt & output
      const provider = subagentProviders.get("ar-local-claude")!;
      expect(provider).toBeDefined();
      const run = await provider.start({
        prompt: [{ type: "text", text: "hello-dsh-subagent" }],
        parent: { session: { header: { cwd: workspaceDir } } },
      });
      expect(run.localAgent).toBeUndefined();
      const runResult = await run.result;
      expect(runResult.stopReason).toBe("completed");
      expect(runResult.output).toEqual([
        { type: "text", text: "dsh-acp-ok:hello-dsh-subagent" },
      ]);
    } finally {
      await plugin.dispose();
    }
  }, 30_000);

  it("consumes synced remote password-mode { command, args, env } directly (ZERO resolveEntryEnv) over real SSH to compiled agent-remote serve", async () => {
    expect(fs.existsSync(COMPILED_BIN)).toBe(true);

    const serverHome = createTempDir("dsh-remote-acp-srv-");
    const pluginHome = createTempDir("dsh-remote-acp-home-");
    const fakeBinDir = createTempDir("dsh-remote-acp-fake-bin-");
    const workspaceDir = createTempDir("dsh-remote-acp-ws-");
    createFakeClaudeBin(fakeBinDir);

    const sshPort = await getFreePort();
    const webPort = await getFreePort();

    // Start real compiled `agent-remote serve` with fake `claude` on PATH
    const origPath = process.env.PATH ?? "";
    process.env.PATH = `${fakeBinDir}${path.delimiter}${origPath}`;

    const remoteServer = new LocalServerManager({
      dshHome: serverHome,
      ensureBinary: async () => COMPILED_BIN,
      config: {
        enabled: true,
        baseIp: "127.0.0.1",
        sshPort,
        webPort,
        exposeLocalRuntime: false,
      },
    });

    const acpEntry: CordisEntryLike = {
      id: ACP_ADAPTER_NAMESPACE,
      options: { id: ACP_ADAPTER_NAMESPACE, name: ACP_ADAPTER_PACKAGE, config: {} },
    };
    const ownEntry: CordisEntryLike = {
      id: PLUGIN_ID,
      options: { id: PLUGIN_ID, name: PLUGIN_ID, config: {} },
    };
    const credentialsStore = new Map<string, string>();

    const ctx: DshPluginContext = {
      dshHomePath: () => pluginHome,
      fiber: { entry: ownEntry },
      configEditor: {
        entries: () => [ownEntry, acpEntry],
        edit<T = Record<string, unknown>>(entry: CordisEntryLike, updater: (c: T) => T) {
          entry.options.config = structuredClone(
            updater(structuredClone((entry.options.config ?? {}) as T)),
          ) as Record<string, unknown>;
        },
      },
      credentials: {
        async resolve(ref) {
          const val = credentialsStore.get(ref);
          return val !== undefined ? { value: val, source: "vault" } : undefined;
        },
        async set(ref, val) {
          credentialsStore.set(ref, val);
        },
        async unset(ref) {
          credentialsStore.delete(ref);
        },
      },
    };

    const plugin = await createAgentRemotePlugin(ctx, {
      initialConfig: {
        binaryPath: COMPILED_BIN,
        localServer: {
          enabled: false,
          baseIp: "127.0.0.1",
          sshPort: 2222,
          webPort: 3000,
          exposeLocalRuntime: false,
          localTools: "client",
          preferSandboxPlacement: false,
        },
      },
      autoStart: true,
    });

    try {
      await remoteServer.start();
      const adminPassword = (await remoteServer.getAdminPassword())!;
      expect(adminPassword).toBeTruthy();

      await plugin.rpc.saveRemoteServer({
        id: "ssh-box",
        name: "SSH Box",
        enabled: true,
        host: `127.0.0.1:${sshPort}`,
        username: "admin",
        authMode: "password",
        password: adminPassword,
        tools: "client",
        placement: "outside",
      });

      // Saving an enabled connection must publish the discovered profiles.
      expect(acpEntry.options.config?.agents).toHaveProperty("ar-ssh-box-claude");
      await plugin.rpc.toggleRemoteServer("ssh-box", false);
      expect(acpEntry.options.config?.agents).not.toHaveProperty("ar-ssh-box-claude");
      await plugin.rpc.toggleRemoteServer("ssh-box", true);

      // Pull RAW entry straight from synced dsh-acp-adapter config
      const syncedAcp = acpEntry.options.config as {
        agents: Record<string, AcpAdapterAgentEntry>;
      };
      const entry = syncedAcp.agents["ar-ssh-box-claude"]!;
      expect(entry).toBeDefined();
      expect(entry.catalogId).toBe("claude-acp");
      expect("runtime" in entry).toBe(false);
      expect(Object.keys(entry.env)).toEqual(["AGENT_REMOTE_CONFIG"]);
      expect(JSON.stringify(acpEntry.options.config)).not.toContain(adminPassword);

      // Spawn directly with RAW { command, args, env } — NO resolveEntryEnv!
      // Verify initialize -> session/new (configOptions) -> session/set_config_option (model + reasoning_effort) -> session/prompt over real SSH!
      const remoteRoundTrip = await runRawEntryAcpRoundTrip(
        entry,
        workspaceDir,
        "echo-config:hello-remote-ssh",
        undefined,
        [
          { configId: "model", value: "opus" },
          { configId: "reasoning_effort", value: "max" },
        ],
      );
      expect(remoteRoundTrip.initialConfigOptions).toBeDefined();
      expect(remoteRoundTrip.initialConfigOptions).toHaveLength(3);
      expect(remoteRoundTrip.initialConfigOptions![0]).toMatchObject({
        id: "model",
        category: "model",
        currentValue: "sonnet",
      });
      expect(remoteRoundTrip.initialConfigOptions![1]).toMatchObject({
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: "high",
      });
      expect(remoteRoundTrip.initialConfigOptions![2]).toMatchObject({
        id: "workspace_tools",
        currentValue: "client",
      });
      expect(remoteRoundTrip.finalConfigOptions![0]).toMatchObject({
        id: "model",
        currentValue: "opus",
      });
      expect(remoteRoundTrip.finalConfigOptions![1]).toMatchObject({
        id: "reasoning_effort",
        currentValue: "max",
      });
      expect(remoteRoundTrip.text).toContain(
        "dsh-acp-ok:echo-config:hello-remote-ssh[model=opus,effort=max]",
      );
    } finally {
      process.env.PATH = origPath;
      await plugin.dispose();
      await remoteServer.dispose();
    }
  }, 40_000);
});
