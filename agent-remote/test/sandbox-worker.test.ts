import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import {
  classifyNetworkInterfaces,
  parseTailscaleStatusJson,
  probeNetworkInterfaces,
  probeTailscaleStatus,
  type ProbeNetworkInterfacesResult,
} from "../src/network/interfaces.ts";
import { probeSandboxCapabilities } from "../src/sandbox/index.ts";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..");
const CLI_ENTRY = path.join(PACKAGE_ROOT, "src", "cli", "index.ts");
const COMPILED_BIN = path.join(PACKAGE_ROOT, "dist", "agent-remote");

const tempDirs: string[] = [];
const spawnedChildren: ChildProcessWithoutNullStreams[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop();
    if (child && child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

interface NdjsonMessage {
  type: string;
  id?: string;
  [key: string]: unknown;
}

class SandboxWorkerClient {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly stderrChunks: string[] = [];
  private readonly lineQueue: NdjsonMessage[] = [];
  private readonly waiters: Array<{
    predicate: (msg: NdjsonMessage) => boolean;
    resolve: (msg: NdjsonMessage) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private readonly rl: readline.Interface;
  readonly exitPromise: Promise<number | null>;

  constructor(cmd: string, args: string[], cwd: string) {
    this.proc = spawn(cmd, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    spawnedChildren.push(this.proc);

    this.proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrChunks.push(chunk.toString("utf8"));
    });

    this.exitPromise = new Promise<number | null>((resolve) => {
      this.proc.once("close", (code) => resolve(code));
    });

    this.rl = readline.createInterface({
      input: this.proc.stdout,
      crlfDelay: Infinity,
    });

    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed) as NdjsonMessage;
      for (let i = 0; i < this.waiters.length; i++) {
        const waiter = this.waiters[i]!;
        if (waiter.predicate(msg)) {
          this.waiters.splice(i, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
          return;
        }
      }
      this.lineQueue.push(msg);
    });
  }

  send(msg: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  waitForMessage(
    predicate: (msg: NdjsonMessage) => boolean,
    timeoutMs = 15_000,
  ): Promise<NdjsonMessage> {
    for (let i = 0; i < this.lineQueue.length; i++) {
      const queued = this.lineQueue[i]!;
      if (predicate(queued)) {
        this.lineQueue.splice(i, 1);
        return Promise.resolve(queued);
      }
    }

    return new Promise<NdjsonMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(
          new Error(
            `Timed out waiting for NDJSON message after ${timeoutMs}ms. stderr:\n${this.stderrChunks.join("")}`,
          ),
        );
      }, timeoutMs);

      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  async callTool(
    id: string,
    tool: string,
    input: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<{ id: string; type: "result"; isError: boolean; text: string; durationMs: number }> {
    this.send({ id, type: "call", tool, input });
    const msg = await this.waitForMessage(
      (m) => m.type === "result" && m.id === id,
      timeoutMs,
    );
    return msg as {
      id: string;
      type: "result";
      isError: boolean;
      text: string;
      durationMs: number;
    };
  }

  closeStdin(): void {
    this.proc.stdin.end();
  }
}

describe("__sandbox-worker persistent MXC sandbox NDJSON protocol", () => {
  test("ready handshake, all 6 workspace tools, ../ escape denial, --deny-path, abort kills sleep 60 within 2s, and stdin EOF cleans up sessionTempDir", async () => {
    const workspace = makeTempDir("ar-sbx-worker-ws-");
    const fakeDshHome = makeTempDir("ar-sbx-worker-dsh-");
    const credentialsFile = path.join(fakeDshHome, ".credentials.yaml");
    fs.writeFileSync(credentialsFile, "api_key: super-secret-dsh-credential\n", "utf8");

    const wsDeniedFile = path.join(workspace, ".credentials.yaml");
    fs.writeFileSync(wsDeniedFile, "workspace_secret: do-not-read\n", "utf8");

    // Non-dot denied subdirectory inside workspace (e.g. $DSH_HOME/agent-remote)
    const wsDeniedDir = path.join(workspace, "agent-remote");
    const wsDeniedNestedFile = path.join(wsDeniedDir, "clients", "card.json");
    fs.mkdirSync(path.dirname(wsDeniedNestedFile), { recursive: true });
    fs.writeFileSync(
      wsDeniedNestedFile,
      JSON.stringify({ token: "secret_token_123" }),
      "utf8",
    );

    const worker = new SandboxWorkerClient(
      process.execPath,
      [
        "run",
        CLI_ENTRY,
        "__sandbox-worker",
        "--workspace",
        workspace,
        "--network",
        "auto",
        "--deny-path",
        credentialsFile,
        "--deny-path",
        wsDeniedFile,
        "--deny-path",
        wsDeniedDir,
      ],
      PACKAGE_ROOT,
    );

    // 1. Ready handshake
    const ready = await worker.waitForMessage((m) => m.type === "ready");
    expect(ready.workspaceRoot).toBe(fs.realpathSync(workspace));
    expect(["public-only", "none"]).toContain(String(ready.effectiveNetworkMode));
    const caps = ready.capabilities as {
      platform: string;
      backends: string[];
      canEnforceNoneNetwork: boolean;
      canEnforcePublicOnlyNetwork: boolean;
    };
    expect(caps.platform).toBe(process.platform);
    expect(caps.canEnforceNoneNetwork).toBe(true);
    expect(caps.backends).toContain("bubblewrap");

    // 2. ping -> pong
    worker.send({ id: "ping-1", type: "ping" });
    const pong = await worker.waitForMessage((m) => m.type === "pong" && m.id === "ping-1");
    expect(pong.type).toBe("pong");

    // 3. Write tool
    const writeRes = await worker.callTool("call-write", "Write", {
      path: "src/hello.txt",
      content: "line one\nhello sandbox world\nline three\n",
    });
    expect(writeRes.isError).toBe(false);
    expect(writeRes.text).toContain("src/hello.txt");
    expect(typeof writeRes.durationMs).toBe("number");

    // 4. Read tool
    const readRes = await worker.callTool("call-read", "Read", {
      path: "src/hello.txt",
    });
    expect(readRes.isError).toBe(false);
    expect(readRes.text).toContain("hello sandbox world");

    // 5. Edit tool
    const editRes = await worker.callTool("call-edit", "Edit", {
      path: "src/hello.txt",
      oldString: "hello sandbox world",
      newString: "hello mxc worker",
    });
    expect(editRes.isError).toBe(false);
    expect(editRes.text).toContain("-hello sandbox world");
    expect(editRes.text).toContain("+hello mxc worker");

    // 6. Glob tool
    const globRes = await worker.callTool("call-glob", "Glob", {
      pattern: "**/*.txt",
    });
    expect(globRes.isError).toBe(false);
    expect(globRes.text).toContain("src/hello.txt");

    // 7. Grep tool
    const grepRes = await worker.callTool("call-grep", "Grep", {
      pattern: "hello mxc worker",
    });
    expect(grepRes.isError).toBe(false);
    expect(grepRes.text).toContain("src/hello.txt");
    expect(grepRes.text).toContain("hello mxc worker");

    // 8. Bash tool inside MXC bubblewrap (also capture sessionTempDir via $TMPDIR)
    const bashRes = await worker.callTool("call-bash", "Bash", {
      command: 'printf "TMPDIR=%s\\n" "$TMPDIR" && cat src/hello.txt',
    });
    expect(bashRes.isError).toBe(false);
    expect(bashRes.text).toContain("hello mxc worker");
    const tmpdirMatch = /TMPDIR=([^\r\n]+)/.exec(bashRes.text);
    expect(tmpdirMatch?.[1]).toBeTruthy();
    const sessionTempDir = tmpdirMatch![1]!.trim();
    expect(fs.existsSync(sessionTempDir)).toBe(true);

    // 9. ../ escape rejection on Read & Write
    const escapeRead = await worker.callTool("call-escape-read", "Read", {
      path: "../outside.txt",
    });
    expect(escapeRead.isError).toBe(true);
    expect(escapeRead.text.toLowerCase()).toContain("escapes workspace");

    const escapeWrite = await worker.callTool("call-escape-write", "Write", {
      path: "../escaped.txt",
      content: "nope",
    });
    expect(escapeWrite.isError).toBe(true);
    expect(escapeWrite.text.toLowerCase()).toContain("escapes workspace");

    // 10. --deny-path blocks reading host .credentials.yaml in Bash (bubblewrap)
    //     and blocks reading workspace .credentials.yaml in Read & Bash
    const deniedBashHost = await worker.callTool("call-deny-bash-host", "Bash", {
      command: `cat "${credentialsFile}"`,
    });
    expect(deniedBashHost.isError).toBe(true);
    expect(deniedBashHost.text).not.toContain("super-secret-dsh-credential");

    const deniedBashWs = await worker.callTool("call-deny-bash-ws", "Bash", {
      command: `cat "${wsDeniedFile}"`,
    });
    expect(deniedBashWs.isError).toBe(true);
    expect(deniedBashWs.text).not.toContain("workspace_secret");

    const deniedReadWs = await worker.callTool("call-deny-read-ws", "Read", {
      path: ".credentials.yaml",
    });
    expect(deniedReadWs.isError).toBe(true);
    expect(deniedReadWs.text).toContain("EACCES");
    expect(deniedReadWs.text).not.toContain("workspace_secret");

    // 10b. Glob & Grep without `path` (or with ancestor `.`) must NOT leak denied subdirectory files/contents
    const globAllRes = await worker.callTool("call-deny-glob-all", "Glob", {
      pattern: "**/*",
    });
    expect(globAllRes.isError).toBe(false);
    expect(globAllRes.text).toContain("src/hello.txt");
    expect(globAllRes.text).not.toContain("agent-remote");
    expect(globAllRes.text).not.toContain("card.json");

    const globDotRes = await worker.callTool("call-deny-glob-dot", "Glob", {
      pattern: "**/*",
      path: ".",
    });
    expect(globDotRes.isError).toBe(false);
    expect(globDotRes.text).not.toContain("card.json");

    const globDirectDenied = await worker.callTool("call-deny-glob-direct", "Glob", {
      pattern: "**/*",
      path: "agent-remote",
    });
    expect(globDirectDenied.isError).toBe(true);
    expect(globDirectDenied.text).toContain("EACCES");

    const grepAllRes = await worker.callTool("call-deny-grep-all", "Grep", {
      pattern: "secret_token_123",
    });
    expect(grepAllRes.isError).toBe(false);
    expect(grepAllRes.text).toBe("");
    expect(grepAllRes.text).not.toContain("secret_token_123");
    expect(grepAllRes.text).not.toContain("card.json");

    const grepFilesRes = await worker.callTool("call-deny-grep-files", "Grep", {
      pattern: "secret_token_123",
      path: ".",
      outputMode: "files_with_matches",
    });
    expect(grepFilesRes.isError).toBe(false);
    expect(grepFilesRes.text).toBe("");

    const grepDirectDenied = await worker.callTool("call-deny-grep-direct", "Grep", {
      pattern: "secret_token_123",
      path: "agent-remote",
    });
    expect(grepDirectDenied.isError).toBe(true);
    expect(grepDirectDenied.text).toContain("EACCES");

    const writeDeniedDir = await worker.callTool("call-deny-write-dir", "Write", {
      path: "agent-remote/clients/injected.json",
      content: "nope",
    });
    expect(writeDeniedDir.isError).toBe(true);
    expect(writeDeniedDir.text).toContain("EACCES");

    const editDeniedDir = await worker.callTool("call-deny-edit-dir", "Edit", {
      path: "agent-remote/clients/card.json",
      oldString: "secret_token_123",
      newString: "tampered",
    });
    expect(editDeniedDir.isError).toBe(true);
    expect(editDeniedDir.text).toContain("EACCES");

    const bashDeniedDir = await worker.callTool("call-deny-bash-dir", "Bash", {
      command: 'cat "agent-remote/clients/card.json"',
    });
    expect(bashDeniedDir.isError).toBe(true);
    expect(bashDeniedDir.text).not.toContain("secret_token_123");

    // 11. abort kills `sleep 60` process tree within 2s
    worker.send({
      id: "call-sleep",
      type: "call",
      tool: "Bash",
      input: { command: "sh -c 'sleep 60'" },
    });

    // Give bwrap a brief moment to spawn sleep 60, then send abort
    await new Promise((resolve) => setTimeout(resolve, 250));
    const abortStart = Date.now();
    worker.send({ id: "call-sleep", type: "abort" });
    const abortRes = await worker.waitForMessage(
      (m) => m.type === "result" && m.id === "call-sleep",
      3_000,
    );
    const abortElapsedMs = Date.now() - abortStart;
    expect(abortRes.isError).toBe(true);
    expect(abortElapsedMs).toBeLessThan(2_000);

    // 12. stdin EOF triggers clean exit 0 and deletes sessionTempDir
    worker.closeStdin();
    const exitCode = await worker.exitPromise;
    expect(exitCode).toBe(0);
    expect(fs.existsSync(sessionTempDir)).toBe(false);
  });

  test("fail-closed when --network public-only is explicitly requested on host without public-only support", async () => {
    const caps = probeSandboxCapabilities();
    if (caps.canEnforcePublicOnlyNetwork) {
      return;
    }

    const workspace = makeTempDir("ar-sbx-worker-failclosed-");
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "run",
        CLI_ENTRY,
        "__sandbox-worker",
        "--workspace",
        workspace,
        "--network",
        "public-only",
      ],
      {
        cwd: PACKAGE_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    expect(proc.exitCode).not.toBe(0);
    expect(proc.stdout.toString("utf8").trim()).toBe("");
    expect(proc.stderr.toString("utf8")).toContain("Fail-closed");
  });
});

describe("net-interfaces classification and Tailscale probing", () => {
  test("parseTailscaleStatusJson extracts IPv4 TailscaleIPs and strips trailing dot from Self.DNSName", () => {
    const raw = JSON.stringify({
      TailscaleIPs: ["100.101.102.103", "fd7a:115c:a1e0::1"],
      Self: {
        TailscaleIPs: ["100.101.102.103", "100.64.0.9"],
        DNSName: "devbox.tail1234.ts.net.",
      },
    });
    const parsed = parseTailscaleStatusJson(raw);
    expect(parsed).toEqual({
      tailscaleIps: ["100.101.102.103", "100.64.0.9"],
      magicDnsName: "devbox.tail1234.ts.net",
    });

    expect(parseTailscaleStatusJson("not-json")).toBeNull();
    expect(parseTailscaleStatusJson("{}")).toBeNull();
  });

  test("classifyNetworkInterfaces categorizes loopback, all, tailscale, lan, and public without duplicates", () => {
    const fakeNics: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      lo: [
        {
          address: "127.0.0.1",
          netmask: "255.0.0.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: true,
          cidr: "127.0.0.1/8",
        },
      ],
      tailscale0: [
        {
          address: "100.88.1.5",
          netmask: "255.255.255.255",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "100.88.1.5/32",
        },
      ],
      utun4: [
        {
          address: "100.77.2.6",
          netmask: "255.255.255.255",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "100.77.2.6/32",
        },
      ],
      eth0: [
        {
          address: "192.168.1.42",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: "192.168.1.42/24",
        },
        // Duplicate IP should be deduplicated
        {
          address: "192.168.1.42",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: "192.168.1.42/24",
        },
        {
          address: "203.0.113.55",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: "203.0.113.55/24",
        },
        {
          address: "fe80::1",
          netmask: "ffff:ffff:ffff:ffff::",
          family: "IPv6",
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: "fe80::1/64",
          scopeid: 2,
        },
      ],
      en1: [
        {
          address: "10.0.0.15",
          netmask: "255.0.0.0",
          family: "IPv4",
          mac: "11:22:33:44:55:66",
          internal: false,
          cidr: "10.0.0.15/8",
        },
        {
          address: "169.254.10.20",
          netmask: "255.255.0.0",
          family: "IPv4",
          mac: "11:22:33:44:55:66",
          internal: false,
          cidr: "169.254.10.20/16",
        },
      ],
      docker0: [
        {
          address: "172.17.0.1",
          netmask: "255.255.0.0",
          family: "IPv4",
          mac: "02:42:ac:11:00:01",
          internal: false,
          cidr: "172.17.0.1/16",
        },
      ],
      "br-deadbeef1234": [
        {
          address: "172.18.0.1",
          netmask: "255.255.0.0",
          family: "IPv4",
          mac: "02:42:ac:12:00:01",
          internal: false,
          cidr: "172.18.0.1/16",
        },
      ],
      veth9988aabb: [
        {
          address: "10.200.0.1",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "02:42:0a:c8:00:01",
          internal: false,
          cidr: "10.200.0.1/24",
        },
      ],
    };

    const result = classifyNetworkInterfaces(fakeNics, {
      tailscaleIps: ["100.88.1.5"],
      magicDnsName: "workstation.tail99.ts.net",
    });

    const byAddress = new Map(result.interfaces.map((i) => [i.address, i]));
    expect(byAddress.get("127.0.0.1")?.kind).toBe("loopback");
    expect(byAddress.get("0.0.0.0")?.kind).toBe("all");
    expect(byAddress.get("100.88.1.5")?.kind).toBe("tailscale");
    expect(byAddress.get("100.88.1.5")?.magicDnsName).toBe("workstation.tail99.ts.net");
    expect(byAddress.get("100.77.2.6")?.kind).toBe("tailscale");
    expect(byAddress.get("192.168.1.42")?.kind).toBe("lan");
    expect(byAddress.get("10.0.0.15")?.kind).toBe("lan");
    expect(byAddress.get("203.0.113.55")?.kind).toBe("public");
    // Link-local 169.254.x.x and virtual container bridges are skipped
    expect(byAddress.has("169.254.10.20")).toBe(false);
    expect(byAddress.has("172.17.0.1")).toBe(false);
    expect(byAddress.has("172.18.0.1")).toBe(false);
    expect(byAddress.has("10.200.0.1")).toBe(false);
    // Deduplicated
    expect(result.interfaces.filter((i) => i.address === "192.168.1.42").length).toBe(1);
  });

  test("silently degrades when tailscale binary is not installed on PATH", async () => {
    const emptyBinDir = makeTempDir("ar-no-tailscale-path-");
    const prevPath = process.env.PATH;
    process.env.PATH = emptyBinDir;
    try {
      const tsStatus = await probeTailscaleStatus(500);
      expect(tsStatus).toBeNull();

      const res = await probeNetworkInterfaces();
      expect(res.interfaces.some((i) => i.kind === "loopback" && i.address === "127.0.0.1")).toBe(
        true,
      );
      expect(res.interfaces.some((i) => i.kind === "all" && i.address === "0.0.0.0")).toBe(true);
    } finally {
      if (prevPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = prevPath;
      }
    }
  });
});

describe("compiled dist/agent-remote __sandbox-worker and net-interfaces in empty /tmp", () => {
  test("compiled binary runs __sandbox-worker and net-interfaces --json cleanly from empty /tmp", async () => {
    if (!fs.existsSync(COMPILED_BIN)) {
      const buildProc = Bun.spawnSync(["bun", "run", "compile"], {
        cwd: PACKAGE_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(buildProc.exitCode).toBe(0);
    }

    const emptyCwd = makeTempDir("ar-compiled-empty-cwd-");
    const workspace = makeTempDir("ar-compiled-worker-ws-");

    // 1. net-interfaces --json
    const netProc = Bun.spawnSync([COMPILED_BIN, "net-interfaces", "--json"], {
      cwd: emptyCwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(netProc.exitCode).toBe(0);
    const netParsed = JSON.parse(netProc.stdout.toString("utf8")) as ProbeNetworkInterfacesResult;
    expect(Array.isArray(netParsed.interfaces)).toBe(true);
    expect(
      netParsed.interfaces.some((i) => i.kind === "loopback" && i.address === "127.0.0.1"),
    ).toBe(true);
    expect(netParsed.interfaces.some((i) => i.kind === "all" && i.address === "0.0.0.0")).toBe(
      true,
    );

    // 2. __sandbox-worker ready + Write + Bash + EOF cleanup
    const worker = new SandboxWorkerClient(
      COMPILED_BIN,
      ["__sandbox-worker", "--workspace", workspace, "--network", "auto"],
      emptyCwd,
    );
    const ready = await worker.waitForMessage((m) => m.type === "ready");
    expect(ready.workspaceRoot).toBe(fs.realpathSync(workspace));
    const caps = ready.capabilities as { canEnforceNoneNetwork: boolean; backends: string[] };
    expect(caps.canEnforceNoneNetwork).toBe(true);
    expect(caps.backends).toContain("bubblewrap");

    const writeRes = await worker.callTool("c1", "Write", {
      path: "compiled.txt",
      content: "from-compiled-binary",
    });
    expect(writeRes.isError).toBe(false);

    const bashRes = await worker.callTool("c2", "Bash", {
      command: 'printf "TMP=%s|" "$TMPDIR" && cat compiled.txt',
    });
    expect(bashRes.isError).toBe(false);
    expect(bashRes.text).toContain("from-compiled-binary");
    const tmpMatch = /TMP=([^|]+)\|/.exec(bashRes.text);
    expect(tmpMatch?.[1]).toBeTruthy();
    const workerTmp = tmpMatch![1]!.trim();
    expect(fs.existsSync(workerTmp)).toBe(true);

    worker.closeStdin();
    const exitCode = await worker.exitPromise;
    expect(exitCode).toBe(0);
    expect(fs.existsSync(workerTmp)).toBe(false);
  });
});
