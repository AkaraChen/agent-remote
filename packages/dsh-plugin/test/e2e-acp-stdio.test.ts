import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { afterEach, describe, expect, it } from "bun:test";
import {
  ACP_ADAPTER_NAMESPACE,
  buildManagedAcpEntries,
  resolveEntryEnv,
  type AcpAdapterAgentEntry,
  type DshPluginContext,
  createAgentRemotePlugin,
} from "../src/index.ts";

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

/**
 * Creates a deterministic fake `claude` CLI executable on PATH that speaks
 * Claude Code's `--output-format stream-json --input-format stream-json` dialect
 * so `agent-remote local --agent claude` runs real stdio ACP v1 end-to-end
 * without needing external LLM network access.
 */
function createFakeClaudeBin(dir: string): string {
  const scriptPath = path.join(dir, "claude");
  const script = `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  console.log("2.0.0 (Claude Code)");
  process.exit(0);
}

const readline = await import("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const sessionId = "fake-claude-session-1";

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

send({
  type: "system",
  subtype: "init",
  session_id: sessionId,
  cwd: process.cwd(),
  tools: [],
  mcp_servers: [],
  model: "claude-test",
  permissionMode: "default",
});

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
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: msg.request_id,
        response: {},
      },
    });
    continue;
  }

  if (msg.type === "user") {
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
    const reply = "dsh-acp-ok:" + promptText;
    send({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_test_1",
        type: "message",
        role: "assistant",
        model: "claude-test",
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

      // Handle server -> client JSON-RPC requests (e.g. session/request_permission)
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Synced ACP entry stdio E2E", () => {
  it("consumes synced { command, args, env } directly over stdio ACP v1 (initialize -> session/new -> session/prompt)", async () => {
    expect(fs.existsSync(COMPILED_BIN)).toBe(true);

    const dshHome = createTempDir("dsh-acp-stdio-home-");
    const fakeBinDir = createTempDir("dsh-acp-fake-bin-");
    const workspaceDir = createTempDir("dsh-acp-workspace-");
    createFakeClaudeBin(fakeBinDir);

    const settingsStore = new Map<string, Record<string, unknown>>();
    const ctx: DshPluginContext = {
      dshHome,
      settings: {
        get<T = Record<string, unknown>>(ns: string) {
          return settingsStore.get(ns) as T | undefined;
        },
        set<T = Record<string, unknown>>(ns: string, val: T) {
          settingsStore.set(ns, structuredClone(val) as Record<string, unknown>);
        },
      },
    };

    const plugin = await createAgentRemotePlugin(ctx, {
      dshHome,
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
        clientConfigPath: plugin.remoteServersManager.getClientConfigPath(),
      });

      await plugin.acpSync.sync(entries);

      const syncedSettings = settingsStore.get(ACP_ADAPTER_NAMESPACE) as {
        agents: Record<string, AcpAdapterAgentEntry>;
      };
      const entry = syncedSettings.agents["ar-local-claude"]!;
      expect(entry).toBeDefined();
      expect(entry.command).toBe(COMPILED_BIN);

      const resolvedEnv = await resolveEntryEnv(entry);
      const child = spawn(entry.command, entry.args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          ...resolvedEnv,
          PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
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

        const promptRes = await client.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "hello-dsh" }],
        });
        expect(promptRes.stopReason).toBe("end_turn");

        const textChunks = client.updates
          .map((u) => u.update as { sessionUpdate?: string; content?: { type?: string; text?: string } } | undefined)
          .filter(
            (u) =>
              u?.sessionUpdate === "agent_message_chunk" &&
              u?.content?.type === "text" &&
              typeof u?.content?.text === "string",
          )
          .map((u) => u!.content!.text!);

        expect(textChunks.join("")).toContain("dsh-acp-ok:hello-dsh");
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
    } finally {
      await plugin.dispose();
    }
  }, 30_000);
});
