import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  createWorkspaceTools,
  serveWorkspaceMcp,
  type AuthorizeToolCallFn,
} from "../src/tools/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function extractText(result: Record<string, unknown>): string {
  const content = result.content as Array<{ type: string; text?: string }> | undefined;
  return (content ?? [])
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("Machine-as-Tool workspace MCP server", () => {
  test("serves all 6 tools over Streamable HTTP with Bearer auth and enforces workspace isolation", async () => {
    const workspace = makeTempDir("ar-tools-ws-");
    const outside = makeTempDir("ar-tools-out-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "OUTSIDE_SECRET", "utf8");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(workspace, "escape-link.txt"));

    const served = await serveWorkspaceMcp({
      workspaceRoot: workspace,
      name: "workspace",
    });

    const client = new Client({ name: "test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(served.server.url), {
      requestInit: {
        headers: served.server.headers,
      },
    });

    try {
      // Unauthenticated HTTP request must be rejected
      const unauthRes = await fetch(served.server.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(unauthRes.status).toBe(401);

      await client.connect(transport);

      const list = await client.listTools();
      const names = list.tools.map((t) => t.name).sort();
      expect(names).toEqual(["Bash", "Edit", "Glob", "Grep", "Read", "Write"]);

      const readMeta = list.tools.find((t) => t.name === "Read");
      const writeMeta = list.tools.find((t) => t.name === "Write");
      expect(readMeta?.annotations?.readOnlyHint).toBe(true);
      expect(writeMeta?.annotations?.destructiveHint).toBe(true);

      // 1. Write
      const writeRes = await client.callTool({
        name: "Write",
        arguments: {
          path: "src/hello.txt",
          content: "line1\nalpha\nline3\nalpha\nline5",
        },
      });
      expect(writeRes.isError).toBeFalsy();
      expect(fs.readFileSync(path.join(workspace, "src/hello.txt"), "utf8")).toContain("alpha");

      // 2. Read (offset + limit)
      const readRes = await client.callTool({
        name: "Read",
        arguments: { path: "src/hello.txt", offset: 2, limit: 2 },
      });
      expect(readRes.isError).toBeFalsy();
      const readText = extractText(readRes);
      expect(readText).toContain("2\talpha");
      expect(readText).toContain("3\tline3");

      // Read rejects binary files
      fs.writeFileSync(path.join(workspace, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
      const binRes = await client.callTool({
        name: "Read",
        arguments: { path: "bin.dat" },
      });
      expect(binRes.isError).toBe(true);
      expect(extractText(binRes)).toContain("binary");

      // 3. Edit: ambiguous match without replaceAll fails
      const ambiguousEdit = await client.callTool({
        name: "Edit",
        arguments: { path: "src/hello.txt", oldString: "alpha", newString: "beta" },
      });
      expect(ambiguousEdit.isError).toBe(true);
      expect(extractText(ambiguousEdit)).toContain("matched 2 times");

      // Edit: missing oldString fails
      const missingEdit = await client.callTool({
        name: "Edit",
        arguments: { path: "src/hello.txt", oldString: "nonexistent", newString: "beta" },
      });
      expect(missingEdit.isError).toBe(true);

      // Edit: replaceAll succeeds and returns unified diff
      const replaceAllRes = await client.callTool({
        name: "Edit",
        arguments: {
          path: "src/hello.txt",
          oldString: "alpha",
          newString: "beta",
          replaceAll: true,
        },
      });
      expect(replaceAllRes.isError).toBeFalsy();
      const diffText = extractText(replaceAllRes);
      expect(diffText).toContain("-alpha");
      expect(diffText).toContain("+beta");

      // 4. Glob: respects mtime descending and ignores node_modules/.git
      fs.mkdirSync(path.join(workspace, "node_modules/pkg"), { recursive: true });
      fs.writeFileSync(path.join(workspace, "node_modules/pkg/ignored.txt"), "x");
      const olderFile = path.join(workspace, "src/older.txt");
      const newerFile = path.join(workspace, "src/newer.txt");
      fs.writeFileSync(olderFile, "old");
      fs.writeFileSync(newerFile, "new");
      const now = Date.now() / 1000;
      fs.utimesSync(olderFile, now - 60, now - 60);
      fs.utimesSync(newerFile, now + 10, now + 10);

      const globRes = await client.callTool({
        name: "Glob",
        arguments: { pattern: "**/*.txt" },
      });
      expect(globRes.isError).toBeFalsy();
      const globLines = extractText(globRes).split("\n").filter(Boolean);
      expect(globLines[0]).toBe("src/newer.txt");
      expect(globLines).not.toContain("node_modules/pkg/ignored.txt");

      // 5. Grep: content, files_with_matches, count, and --no-follow
      const grepContent = await client.callTool({
        name: "Grep",
        arguments: { pattern: "beta", outputMode: "content" },
      });
      expect(grepContent.isError).toBeFalsy();
      expect(extractText(grepContent)).toContain("src/hello.txt");

      const grepFiles = await client.callTool({
        name: "Grep",
        arguments: { pattern: "BETA", caseInsensitive: true, outputMode: "files_with_matches" },
      });
      expect(grepFiles.isError).toBeFalsy();
      expect(extractText(grepFiles)).toContain("src/hello.txt");

      const grepNoFollow = await client.callTool({
        name: "Grep",
        arguments: { pattern: "OUTSIDE_SECRET" },
      });
      expect(grepNoFollow.isError).toBeFalsy();
      expect(extractText(grepNoFollow)).toBe("");

      // 6. Bash: executes within workspace
      const bashRes = await client.callTool({
        name: "Bash",
        arguments: { command: "pwd && echo hello-bash", cwd: "src" },
      });
      expect(bashRes.isError).toBeFalsy();
      expect(extractText(bashRes)).toContain("hello-bash");
      expect(extractText(bashRes)).toContain(path.join(fs.realpathSync(workspace), "src"));

      // Escape checks: ../ and symlink
      const dotDotRead = await client.callTool({
        name: "Read",
        arguments: { path: `../${path.basename(outside)}/secret.txt` },
      });
      expect(dotDotRead.isError).toBe(true);
      expect(extractText(dotDotRead)).toContain("escapes workspace root");

      const symlinkRead = await client.callTool({
        name: "Read",
        arguments: { path: "escape-link.txt" },
      });
      expect(symlinkRead.isError).toBe(true);
      expect(extractText(symlinkRead)).toContain("escapes workspace root");

      const dotDotBash = await client.callTool({
        name: "Bash",
        arguments: { command: "pwd", cwd: ".." },
      });
      expect(dotDotBash.isError).toBe(true);
      expect(extractText(dotDotBash)).toContain("escapes workspace root");

      // Chained / indirect dangling symlink PoC:
      // sublink -> outside (existing dir), dangling -> sublink/pwned.txt (nonexistent file)
      fs.symlinkSync(outside, path.join(workspace, "sublink"));
      fs.symlinkSync("sublink/pwned.txt", path.join(workspace, "dangling"));
      const chainedWrite = await client.callTool({
        name: "Write",
        arguments: { path: "dangling", content: "pwned" },
      });
      expect(chainedWrite.isError).toBe(true);
      expect(extractText(chainedWrite)).toContain("escapes workspace root");
      expect(fs.existsSync(path.join(outside, "pwned.txt"))).toBe(false);

      // Cyclic symlink loop must fail cleanly without stack overflow
      fs.symlinkSync("loop-b", path.join(workspace, "loop-a"));
      fs.symlinkSync("loop-a", path.join(workspace, "loop-b"));
      const loopWrite = await client.callTool({
        name: "Write",
        arguments: { path: "loop-a", content: "loop" },
      });
      expect(loopWrite.isError).toBe(true);
      expect(extractText(loopWrite)).toContain("Too many symlink hops");
    } finally {
      await client.close();
      await served.close();
    }
  });

  test("honors authorizeToolCall hook for allow and deny decisions", async () => {
    const workspace = makeTempDir("ar-tools-authz-");
    fs.writeFileSync(path.join(workspace, "a.txt"), "hello", "utf8");

    const seenCalls: Array<{ toolName: string; readOnly: boolean }> = [];
    const authorizeToolCall: AuthorizeToolCallFn = async (req) => {
      seenCalls.push({ toolName: req.toolName, readOnly: req.readOnly });
      if (!req.readOnly) {
        return { allowed: false, reason: "Destructive tool requires user approval" };
      }
      return { allowed: true };
    };

    const served = await serveWorkspaceMcp({
      workspaceRoot: workspace,
      authorizeToolCall,
    });
    const client = new Client({ name: "authz-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(served.server.url), {
      requestInit: { headers: served.server.headers },
    });

    try {
      await client.connect(transport);

      const readRes = await client.callTool({
        name: "Read",
        arguments: { path: "a.txt" },
      });
      expect(readRes.isError).toBeFalsy();

      const writeRes = await client.callTool({
        name: "Write",
        arguments: { path: "b.txt", content: "blocked" },
      });
      expect(writeRes.isError).toBe(true);
      expect(extractText(writeRes)).toContain("Destructive tool requires user approval");
      expect(fs.existsSync(path.join(workspace, "b.txt"))).toBe(false);

      expect(seenCalls).toEqual([
        { toolName: "Read", readOnly: true },
        { toolName: "Write", readOnly: false },
      ]);
    } finally {
      await client.close();
      await served.close();
    }
  });

  test("Bash aborts via AbortSignal and kills entire child process tree with tree-kill", async () => {
    const workspace = makeTempDir("ar-tools-kill-");
    const tools = createWorkspaceTools({ workspaceRoot: workspace, bashMode: "host" });
    const bashTool = tools.find((t) => t.name === "Bash");
    expect(bashTool).toBeDefined();

    const pidFile = path.join(workspace, "grandchild.pid");
    const controller = new AbortController();

    const runPromise = bashTool!.handler(
      {
        command: `sleep 30 & echo $! > "${pidFile}"; wait`,
        timeoutMs: 15_000,
      },
      { signal: controller.signal },
    );

    // Wait for grandchild PID file to appear
    const deadline = Date.now() + 5000;
    let grandchildPid = 0;
    while (Date.now() < deadline) {
      if (fs.existsSync(pidFile)) {
        const raw = fs.readFileSync(pidFile, "utf8").trim();
        if (raw) {
          grandchildPid = Number(raw);
          break;
        }
      }
      await Bun.sleep(25);
    }

    expect(grandchildPid).toBeGreaterThan(0);
    expect(isPidAlive(grandchildPid)).toBe(true);

    // Abort and ensure grandchild process is terminated by tree-kill
    controller.abort();
    const res = await runPromise;
    expect(typeof res === "object" && res.isError).toBe(true);

    // Give kernel a brief moment to reap the killed process
    const reapDeadline = Date.now() + 2000;
    while (Date.now() < reapDeadline && isPidAlive(grandchildPid)) {
      await Bun.sleep(25);
    }
    expect(isPidAlive(grandchildPid)).toBe(false);
  });
});
