import { afterAll, describe, expect, it } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  client as createAcpClientApp,
  ndJsonStream,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";
import { utils as sshUtils } from "ssh2";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const BINARY_PATH = path.join(REPO_ROOT, "dist", "agent-remote");

const tempDirs: string[] = [];
const spawnedChildren: ChildProcess[] = [];

async function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve();
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once("exit", onExit);
  });
}

afterAll(async () => {
  for (const child of spawnedChildren) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
    }
  }
  await Promise.all(spawnedChildren.map((child) => waitForChildExit(child, 2_000)));
  for (const child of spawnedChildren) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
    }
  }
  await Promise.all(spawnedChildren.map((child) => waitForChildExit(child, 2_000)));
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Failed to allocate free port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function createCookieFetch() {
  const cookies = new Map<string, string>();
  return async (url: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    if (cookies.size > 0) {
      headers.set(
        "cookie",
        [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; "),
      );
    }
    const res = await fetch(url, { ...init, headers });
    const setCookies =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : res.headers.get("set-cookie")
          ? [res.headers.get("set-cookie")!]
          : [];
    for (const sc of setCookies) {
      const firstPart = sc.split(";")[0]?.trim();
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const val = firstPart.slice(eqIdx + 1).trim();
      if (val === "" || /max-age=0/i.test(sc)) {
        cookies.delete(name);
      } else {
        cookies.set(name, val);
      }
    }
    return res;
  };
}

function generateEd25519KeypairFiles(dir: string): {
  privateKeyPath: string;
  publicKeyOpenSsh: string;
} {
  const generated = sshUtils.generateKeyPairSync("ed25519", { comment: "alice@e2e" });
  const privateKeyPath = path.join(dir, "id_ed25519");
  fs.writeFileSync(privateKeyPath, generated.private, { mode: 0o600 });
  return {
    privateKeyPath,
    publicKeyOpenSsh: generated.public.trim(),
  };
}

function getLatestMtimeMs(targetPath: string): number {
  if (!fs.existsSync(targetPath)) return 0;
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) return stat.mtimeMs;
  if (!stat.isDirectory()) return 0;

  let maxMtime = stat.mtimeMs;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const full = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      maxMtime = Math.max(maxMtime, getLatestMtimeMs(full));
    } else if (entry.isFile()) {
      maxMtime = Math.max(maxMtime, fs.statSync(full).mtimeMs);
    }
  }
  return maxMtime;
}

function isBinaryStale(): boolean {
  if (!fs.existsSync(BINARY_PATH)) return true;
  const binMtime = fs.statSync(BINARY_PATH).mtimeMs;
  const watchedPaths = [
    path.join(REPO_ROOT, "src"),
    path.join(REPO_ROOT, "web", "src"),
    path.join(REPO_ROOT, "web", "index.html"),
    path.join(REPO_ROOT, "scripts"),
    path.join(REPO_ROOT, "native", "agent-credentials-napi", "src"),
    path.join(REPO_ROOT, "native", "agent-credentials-napi", "Cargo.toml"),
  ];
  return watchedPaths.some((p) => getLatestMtimeMs(p) > binMtime);
}

async function ensureCompiledBinary(): Promise<void> {
  if (!isBinaryStale()) {
    return;
  }
  const proc = Bun.spawn(["bun", "run", "compile"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(`bun run compile failed (exit ${exitCode}): ${stderr}`);
  }
}

describe("True single-binary /tmp release E2E", () => {
  it("runs standalone dist/agent-remote from an empty /tmp dir with embedded UI, API, and SSH ACP round-trip", async () => {
    await ensureCompiledBinary();

    // Verify compile left BOTH src/web/embedded-assets.gen.ts and src/credentials/embedded-addon.gen.ts as clean empty stubs
    const stubContent = fs.readFileSync(
      path.join(REPO_ROOT, "src", "web", "embedded-assets.gen.ts"),
      "utf8",
    );
    expect(stubContent).toContain("export const EMBEDDED_WEB_ASSETS: Record<string, EmbeddedWebAsset> = {};");
    expect(stubContent).not.toContain('with { type: "file" }');

    const addonStubContent = fs.readFileSync(
      path.join(REPO_ROOT, "src", "credentials", "embedded-addon.gen.ts"),
      "utf8",
    );
    expect(addonStubContent).toContain("export const EMBEDDED_CREDENTIALS_ADDON: string | null = null;");
    expect(addonStubContent).not.toContain('with { type: "file" }');

    // 1. Copy ONLY dist/agent-remote into a brand-new empty /tmp/ar-release-... directory
    const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-release-"));
    tempDirs.push(releaseDir);

    const standaloneBin = path.join(releaseDir, "agent-remote");
    fs.copyFileSync(BINARY_PATH, standaloneBin);
    fs.chmodSync(standaloneBin, 0o755);

    // Sanity check: releaseDir contains ONLY agent-remote
    expect(fs.readdirSync(releaseDir)).toEqual(["agent-remote"]);

    // Prepare an isolated server HOME with a static Claude API key (.claude.json)
    // so we verify the $bunfs-embedded Rust N-API .node extracts and executes from an empty directory.
    const serverHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-server-home-"));
    tempDirs.push(serverHomeDir);
    fs.writeFileSync(
      path.join(serverHomeDir, ".claude.json"),
      JSON.stringify({ primaryApiKey: "sk-ant-api03-e2e-key" }),
    );

    const webPort = await getFreePort();
    const sshPort = await getFreePort();
    const baseUrl = `http://127.0.0.1:${webPort}`;

    // Build clean server env without host provider API keys so extraction comes strictly from serverHomeDir
    const serverEnv: Record<string, string | undefined> = {
      ...process.env,
      HOME: serverHomeDir,
      AGENT_REMOTE_ADMIN_PASSWORD: "",
    };
    for (const key of [
      "ANTHROPIC_API_KEY",
      "CLAUDE_API_KEY",
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "GEMINI_API_KEY",
      "XAI_API_KEY",
      "MOONSHOT_API_KEY",
      "KIMI_API_KEY",
      "DEEPSEEK_API_KEY",
      "DASHSCOPE_API_KEY",
    ]) {
      delete serverEnv[key];
    }

    // 2. Start ./agent-remote serve from the empty releaseDir
    const serverProc = spawn(
      "./agent-remote",
      [
        "serve",
        "--db",
        "./prod.db",
        "--data-dir",
        "./data",
        "--web-port",
        String(webPort),
        "--ssh-port",
        String(sshPort),
      ],
      {
        cwd: releaseDir,
        env: serverEnv,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    spawnedChildren.push(serverProc);

    let combinedLogs = "";
    let adminPassword = "";
    let serverReady = false;

    const readyPromise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`Timed out waiting for server startup. Logs:\n${combinedLogs}`));
      }, 20_000);

      const onData = (chunk: Buffer) => {
        combinedLogs += chunk.toString("utf8");
        const pwMatch = combinedLogs.match(
          /Created default admin account \(username="admin", password="([^"]+)"\)/,
        );
        if (pwMatch?.[1]) {
          adminPassword = pwMatch[1];
        }
        if (
          adminPassword &&
          combinedLogs.includes("Control plane listening on") &&
          combinedLogs.includes("SSH ACP gateway listening on")
        ) {
          serverReady = true;
          clearTimeout(timeout);
          resolve();
        }
      };

      serverProc.stdout?.on("data", onData);
      serverProc.stderr?.on("data", onData);
      serverProc.once("exit", (code) => {
        if (!serverReady) {
          clearTimeout(timeout);
          reject(new Error(`Server exited early with code ${code}. Logs:\n${combinedLogs}`));
        }
      });
    });

    await readyPromise;
    expect(adminPassword.length).toBeGreaterThanOrEqual(16);

    // 3. Verify embedded SPA HTML, all referenced assets, SPA fallback, and /api/* JSON 404
    const rootRes = await fetch(`${baseUrl}/`);
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toContain("text/html");
    const indexHtml = await rootRes.text();
    expect(indexHtml).toContain('<div id="root"></div>');

    const adminUsersPageRes = await fetch(`${baseUrl}/admin/users`);
    expect(adminUsersPageRes.status).toBe(200);
    expect(adminUsersPageRes.headers.get("content-type")).toContain("text/html");
    expect(await adminUsersPageRes.text()).toBe(indexHtml);

    const scriptSrcs = [...indexHtml.matchAll(/<script[^>]+src="(\/assets\/[^"]+)"/g)].map(
      (m) => m[1]!,
    );
    const cssHrefs = [
      ...indexHtml.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="(\/assets\/[^"]+)"/g),
    ].map((m) => m[1]!);

    expect(scriptSrcs.length).toBeGreaterThan(0);
    expect(cssHrefs.length).toBeGreaterThan(0);

    for (const src of scriptSrcs) {
      const assetRes = await fetch(`${baseUrl}${src}`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("content-type")).toContain("javascript");
      const body = await assetRes.text();
      expect(body.length).toBeGreaterThan(100);
    }

    for (const href of cssHrefs) {
      const assetRes = await fetch(`${baseUrl}${href}`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("content-type")).toContain("text/css");
      const body = await assetRes.text();
      expect(body.length).toBeGreaterThan(100);
    }

    const notFoundApiRootRes = await fetch(`${baseUrl}/api`);
    expect(notFoundApiRootRes.status).toBe(404);
    expect(notFoundApiRootRes.headers.get("content-type")).toContain("application/json");
    const notFoundRootBody = (await notFoundApiRootRes.json()) as { error?: string };
    expect(notFoundRootBody.error).toBe("Not found");

    const notFoundApiRes = await fetch(`${baseUrl}/api/does-not-exist`);
    expect(notFoundApiRes.status).toBe(404);
    expect(notFoundApiRes.headers.get("content-type")).toContain("application/json");
    const notFoundBody = (await notFoundApiRes.json()) as { error?: string };
    expect(notFoundBody.error).toBe("Not found");

    const missingFaviconRes = await fetch(`${baseUrl}/favicon.ico`);
    expect(missingFaviconRes.status).toBe(404);

    // 4. Login as admin via HTTP API, create alice, register alice's Ed25519 SSH key, set publicSshHost
    const adminFetch = createCookieFetch();
    const adminLoginRes = await adminFetch(`${baseUrl}/api/auth/sign-in/username`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: adminPassword }),
    });
    expect(adminLoginRes.status).toBe(200);

    // 4b. Verify $bunfs-embedded Rust N-API addon extracted .claude.json from serverHomeDir
    const adminAgentsRes = await adminFetch(`${baseUrl}/api/admin/agents`);
    expect(adminAgentsRes.status).toBe(200);
    const { agents: adminAgents } = (await adminAgentsRes.json()) as {
      agents: Array<{
        id: string;
        hasStaticApiKey: boolean;
        agentPlacement: Array<"outside" | "inside">;
      }>;
    };
    const claudeAgent = adminAgents.find((a) => a.id === "claude");
    expect(claudeAgent).toBeDefined();
    expect(claudeAgent?.hasStaticApiKey).toBe(true);
    expect(claudeAgent?.agentPlacement).toContain("inside");

    const codexAgent = adminAgents.find((a) => a.id === "codex");
    expect(codexAgent).toBeDefined();
    expect(codexAgent?.hasStaticApiKey).toBe(false);
    expect(codexAgent?.agentPlacement).toEqual(["outside"]);

    const alicePassword = `Alice_${crypto.randomBytes(8).toString("hex")}!`;
    const createAliceRes = await adminFetch(`${baseUrl}/api/admin/users`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "alice",
        name: "Alice E2E",
        password: alicePassword,
        role: "user",
      }),
    });
    expect(createAliceRes.status).toBe(201);
    const { user: aliceUser } = (await createAliceRes.json()) as { user: { id: string } };

    const clientHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-client-home-"));
    tempDirs.push(clientHomeDir);
    const { privateKeyPath, publicKeyOpenSsh } = generateEd25519KeypairFiles(clientHomeDir);

    const addKeyRes = await adminFetch(`${baseUrl}/api/admin/users/${aliceUser.id}/ssh-keys`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: "alice-e2e", publicKey: publicKeyOpenSsh }),
    });
    expect(addKeyRes.status).toBe(201);

    const publicSshHost = `127.0.0.1:${sshPort}`;
    const patchSettingsRes = await adminFetch(`${baseUrl}/api/admin/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicSshHost }),
    });
    expect(patchSettingsRes.status).toBe(200);

    // 5. Login as alice and verify /api/me/acpc-snippets
    const aliceFetch = createCookieFetch();
    const aliceLoginRes = await aliceFetch(`${baseUrl}/api/auth/sign-in/username`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "alice", password: alicePassword }),
    });
    expect(aliceLoginRes.status).toBe(200);

    const snippetsRes = await aliceFetch(`${baseUrl}/api/me/acpc-snippets`);
    expect(snippetsRes.status).toBe(200);
    const { snippets } = (await snippetsRes.json()) as {
      snippets: {
        publicSshHost: string;
        username: string;
        install: { unix: string; windows: string };
        agents: Array<{ agentId: string; slug: string; addCommand: string }>;
      };
    };
    expect(snippets.publicSshHost).toBe(publicSshHost);
    expect(snippets.username).toBe("alice");
    expect(snippets.install.unix).toContain("install.sh");
    expect(snippets.install.windows).toContain("install.ps1");
    expect(snippets.agents.length).toBeGreaterThan(0);

    const targetAgentId = snippets.agents[0]!.agentId;
    const clientWorkspaceDir = path.join(clientHomeDir, "workspace");
    fs.mkdirSync(clientWorkspaceDir, { recursive: true });

    // 5b. Client safety guard: refuse --cwd $HOME and --cwd / unless --allow-home is passed
    for (const forbiddenCwd of [clientHomeDir, path.parse(clientWorkspaceDir).root]) {
      const blockedProc = Bun.spawnSync(
        [
          standaloneBin,
          "connect",
          "--host",
          publicSshHost,
          "--user",
          "alice",
          "--agent",
          targetAgentId,
          "--identity",
          privateKeyPath,
          "--cwd",
          forbiddenCwd,
        ],
        {
          cwd: releaseDir,
          env: {
            ...process.env,
            HOME: clientHomeDir,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(blockedProc.exitCode).not.toBe(0);
      expect(blockedProc.stderr.toString("utf8")).toContain("Refusing to start client workspace tools");
    }

    // 6. Use the SAME compiled binary ./agent-remote over real SSH to run ACP v1 initialize -> session/list
    const clientProc = spawn(
      "./agent-remote",
      [
        "connect",
        "--host",
        publicSshHost,
        "--user",
        "alice",
        "--agent",
        targetAgentId,
        "--identity",
        privateKeyPath,
        "--cwd",
        clientWorkspaceDir,
      ],
      {
        cwd: releaseDir,
        env: {
          ...process.env,
          HOME: clientHomeDir,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    spawnedChildren.push(clientProc);

    let clientStderr = "";
    clientProc.stderr?.on("data", (d: Buffer) => {
      clientStderr += d.toString("utf8");
    });

    const acpStream = ndJsonStream(
      Writable.toWeb(clientProc.stdin!) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(clientProc.stdout!) as unknown as ReadableStream<Uint8Array>,
    );

    const acpClient = createAcpClientApp({ name: "single-binary-e2e" }).connect(acpStream);

    try {
      const initResult = await acpClient.agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "single-binary-e2e", version: "1.0.0" },
        clientCapabilities: {},
      });
      expect(initResult.protocolVersion).toBe(PROTOCOL_VERSION);

      const listResult = await acpClient.agent.request("session/list", {});
      expect(Array.isArray(listResult.sessions)).toBe(true);
    } catch (err) {
      throw new Error(
        `ACP round-trip failed: ${err instanceof Error ? err.message : String(err)}\nClient stderr:\n${clientStderr}`,
      );
    } finally {
      clientProc.kill("SIGTERM");
    }
  }, 45_000);

  it("passes bun run typecheck with 0 errors even when native/agent-credentials-napi/agent-credentials.node is absent (fresh-clone safety)", () => {
    const addonPath = path.join(
      REPO_ROOT,
      "native",
      "agent-credentials-napi",
      "agent-credentials.node",
    );
    const backup = fs.existsSync(addonPath) ? fs.readFileSync(addonPath) : null;
    try {
      fs.rmSync(addonPath, { force: true });
      expect(fs.existsSync(addonPath)).toBe(false);

      const proc = Bun.spawnSync(["bun", "run", "typecheck"], {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (proc.exitCode !== 0) {
        throw new Error(
          `bun run typecheck failed without .node binary:\n${proc.stdout.toString()}\n${proc.stderr.toString()}`,
        );
      }
      expect(proc.exitCode).toBe(0);
    } finally {
      if (backup !== null) {
        fs.writeFileSync(addonPath, backup);
      }
    }
  }, 30_000);
});
