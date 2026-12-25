import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { PlatformSupport } from "@microsoft/mxc-sdk/v1";
import {
  FORBIDDEN_EGRESS_CIDRS,
  getHostInterfaceIps,
} from "../src/network/ip-guard.ts";
import {
  assertPlacementAllowed,
  buildSandboxFilesystemPolicy,
  buildSandboxNetworkPolicy,
  probeSandboxCapabilities,
  resolveSafeReadonlyExecutablePaths,
  runInSandbox,
  SandboxCapabilityError,
  SandboxPlacementError,
} from "../src/sandbox/index.ts";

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

describe("sandbox placement & network policy invariants", () => {
  test.skipIf(process.platform !== "darwin")(
    "cancellable public-only commands keep the managed Seatbelt proxy in __sandbox-exec",
    async () => {
      const result = await runInSandbox({
        workspaceRoot: fs.realpathSync(makeTempDir("seatbelt-workspace-")),
        networkMode: "public-only",
        command: "printf sandbox-ok",
        signal: new AbortController().signal,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("sandbox-ok");
    },
  );

  test("assertPlacementAllowed rejects inside placement without static API key", () => {
    expect(() =>
      assertPlacementAllowed({ placement: "outside", hasStaticApiKey: false }),
    ).not.toThrow();
    expect(() =>
      assertPlacementAllowed({ placement: "outside", hasStaticApiKey: true }),
    ).not.toThrow();
    expect(() =>
      assertPlacementAllowed({ placement: "inside", hasStaticApiKey: true }),
    ).not.toThrow();
    expect(() =>
      assertPlacementAllowed({ placement: "inside", hasStaticApiKey: false }),
    ).toThrow(SandboxPlacementError);
  });

  test("buildSandboxNetworkPolicy emits all FORBIDDEN_EGRESS_CIDRS and hostLoopback deny when supported", () => {
    const linuxSupported: PlatformSupport = {
      isSupported: true,
      availableMethods: ["bubblewrap"],
      bubblewrapNetwork: {
        proxyEnforcement: "supported",
        warnings: [],
      },
    };

    const linuxPolicy = buildSandboxNetworkPolicy({
      mode: "public-only",
      platform: "linux",
      support: linuxSupported,
    });
    expect(linuxPolicy.egress?.default).toBe("allow");
    expect(linuxPolicy.ingress).toEqual({ default: "deny", hostLoopback: "deny" });
    const deniedCidrs = linuxPolicy.egress?.deny?.[0]?.to?.map((p) => p.cidr) ?? [];
    for (const cidr of FORBIDDEN_EGRESS_CIDRS) {
      expect(deniedCidrs).toContain(cidr);
    }
    for (const hostIp of getHostInterfaceIps()) {
      const family = net.isIP(hostIp);
      if (family === 4) {
        expect(deniedCidrs).toContain(`${hostIp}/32`);
      } else if (family === 6) {
        expect(deniedCidrs).toContain(`${hostIp}/128`);
      }
    }

    const darwinSupported: PlatformSupport = {
      isSupported: true,
      availableMethods: ["seatbelt"],
    };
    expect(() =>
      buildSandboxNetworkPolicy({
        mode: "public-only",
        platform: "darwin",
        support: darwinSupported,
      }),
    ).toThrow(SandboxCapabilityError);

    const darwinPolicy = buildSandboxNetworkPolicy({
      mode: "public-only",
      platform: "darwin",
      support: darwinSupported,
      proxyUrl: "http://127.0.0.1:41234",
    });
    expect(darwinPolicy.runtimeConfig?.networkProxy).toBe("http://127.0.0.1:41234");
    expect(darwinPolicy.ingress).toEqual({ default: "deny", hostLoopback: "deny" });
  });
});

describe("MXC v1 real bubblewrap execution on Linux", () => {
  test("enforces workspace writability, outside read-only/unwritable, deniedPaths, env isolation, and offline network", async () => {
    const caps = probeSandboxCapabilities();
    expect(caps.support.isSupported).toBe(true);
    expect(caps.support.availableMethods).toContain("bubblewrap");

    const workspace = makeTempDir("ar-sbx-ws-");
    const outsideDir = makeTempDir("ar-sbx-out-");
    const secretDir = makeTempDir("ar-sbx-secret-");
    const secretFile = path.join(secretDir, "id_rsa");
    fs.writeFileSync(secretFile, "PRIVATE_KEY_MATERIAL", "utf8");

    // 1. stdout / exitCode and workspaceRoot writability
    const writeRes = await runInSandbox({
      command: `sh -c 'echo sandbox-ok && echo written > "${path.join(workspace, "created.txt")}"'`,
      workspaceRoot: workspace,
      networkMode: "none",
      timeoutMs: 10_000,
    });
    expect(writeRes.exitCode).toBe(0);
    expect(writeRes.stdout.trim()).toBe("sandbox-ok");
    expect(fs.readFileSync(path.join(workspace, "created.txt"), "utf8").trim()).toBe("written");

    // 2. Outside workspace is NOT writable
    const outsideWrite = await runInSandbox({
      command: `sh -c 'echo nope > "${path.join(outsideDir, "escaped.txt")}"'`,
      workspaceRoot: workspace,
      networkMode: "none",
      timeoutMs: 10_000,
    });
    expect(outsideWrite.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(outsideDir, "escaped.txt"))).toBe(false);

    // 3. deniedPaths sensitive file is NOT readable
    const deniedRead = await runInSandbox({
      command: `sh -c 'cat "${secretFile}"'`,
      workspaceRoot: workspace,
      extraDeniedPaths: [secretDir],
      networkMode: "none",
      timeoutMs: 10_000,
    });
    expect(deniedRead.exitCode).not.toBe(0);
    expect(deniedRead.stdout).not.toContain("PRIVATE_KEY_MATERIAL");

    // 4. inheritDefaultEnvironment: false filters host secret env vars
    const prevSecret = process.env.AGENT_REMOTE_TEST_HOST_SECRET;
    process.env.AGENT_REMOTE_TEST_HOST_SECRET = "super-secret-host-token";
    try {
      const envRes = await runInSandbox({
        command: `sh -c 'printf "%s|%s" "$AGENT_REMOTE_TEST_HOST_SECRET" "$SANDBOX_SAFE_VAR"'`,
        workspaceRoot: workspace,
        extraEnv: { SANDBOX_SAFE_VAR: "visible" },
        networkMode: "none",
        timeoutMs: 10_000,
      });
      expect(envRes.exitCode).toBe(0);
      expect(envRes.stdout).toBe("|visible");
    } finally {
      if (prevSecret === undefined) {
        delete process.env.AGENT_REMOTE_TEST_HOST_SECRET;
      } else {
        process.env.AGENT_REMOTE_TEST_HOST_SECRET = prevSecret;
      }
    }

    // 5. "none" network policy blocks loopback access to a host listener
    const loopbackServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("HOST_LOOPBACK_REACHED"),
    });
    try {
      const netRes = await runInSandbox({
        command: `sh -c 'bun -e "const r = await fetch(\\"http://127.0.0.1:${loopbackServer.port}\\"); console.log(await r.text());"'`,
        workspaceRoot: workspace,
        networkMode: "none",
        timeoutMs: 10_000,
      });
      expect(netRes.exitCode).not.toBe(0);
      expect(netRes.stdout).not.toContain("HOST_LOOPBACK_REACHED");
    } finally {
      loopbackServer.stop(true);
    }

    // 6. Fail-closed when host lacks slirp4netns for "public-only"
    if (!caps.canEnforcePublicOnlyNetwork) {
      await expect(
        runInSandbox({
          command: "echo should-not-run",
          workspaceRoot: workspace,
          networkMode: "public-only",
          timeoutMs: 10_000,
        }),
      ).rejects.toBeInstanceOf(SandboxCapabilityError);
    }
  });

  test("tightens inside sandbox mounts: executes script directly under $HOME without exposing ~/.claude.json, ~/.codex/auth.json, or ~/.secret.txt", async () => {
    const caps = probeSandboxCapabilities();
    expect(caps.support.isSupported).toBe(true);
    expect(caps.support.availableMethods).toContain("bubblewrap");

    const workspace = makeTempDir("ar-sbx-home-ws-");
    const fakeHome = makeTempDir("ar-sbx-fake-home-");
    const sessionTempDir = makeTempDir("ar-sbx-home-tmp-");

    const claudeJson = path.join(fakeHome, ".claude.json");
    const codexDir = path.join(fakeHome, ".codex");
    const codexAuth = path.join(codexDir, "auth.json");
    const secretTxt = path.join(fakeHome, ".secret.txt");
    const homeScript = path.join(fakeHome, "run-in-home.sh");

    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(claudeJson, '{"primaryApiKey":"sk-ant-secret-claude"}', "utf8");
    fs.writeFileSync(codexAuth, '{"OPENAI_API_KEY":"sk-secret-codex"}', "utf8");
    fs.writeFileSync(secretTxt, "TOP_SECRET_HOME_FILE", "utf8");
    fs.writeFileSync(
      homeScript,
      `#!/bin/sh
echo "SCRIPT_EXECUTED_OK"
cat "${claudeJson}" 2>/dev/null || echo "CLAUDE_BLOCKED"
cat "${codexAuth}" 2>/dev/null || echo "CODEX_BLOCKED"
cat "${secretTxt}" 2>/dev/null || echo "SECRET_BLOCKED"
`,
      { mode: 0o755 },
    );

    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      const safeReadonly = resolveSafeReadonlyExecutablePaths(homeScript);
      expect(safeReadonly).toContain(homeScript);
      expect(safeReadonly).not.toContain(fakeHome);

      const fsPolicy = buildSandboxFilesystemPolicy({
        workspaceRoot: workspace,
        sessionTempDir,
        extraReadonlyPaths: [fakeHome, "/", os.tmpdir(), ...safeReadonly],
      });
      expect(fsPolicy.readonlyPaths).not.toContain(fakeHome);
      expect(fsPolicy.readonlyPaths).not.toContain("/");
      expect(fsPolicy.readonlyPaths).not.toContain(path.resolve(os.tmpdir()));
      expect(fsPolicy.deniedPaths).toContain(claudeJson);
      expect(fsPolicy.deniedPaths).toContain(codexDir);

      const res = await runInSandbox({
        command: `"${homeScript}"`,
        workspaceRoot: workspace,
        sessionTempDir,
        extraReadonlyPaths: safeReadonly,
        networkMode: "none",
        timeoutMs: 10_000,
      });

      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("SCRIPT_EXECUTED_OK");
      expect(res.stdout).toContain("CLAUDE_BLOCKED");
      expect(res.stdout).toContain("CODEX_BLOCKED");
      expect(res.stdout).toContain("SECRET_BLOCKED");
      expect(res.stdout).not.toContain("sk-ant-secret-claude");
      expect(res.stdout).not.toContain("sk-secret-codex");
      expect(res.stdout).not.toContain("TOP_SECRET_HOME_FILE");
    } finally {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
    }
  });

  test("compiled dist/agent-remote probe succeeds in empty /tmp with canEnforceNoneNetwork=true and bubblewrap", async () => {
    const repoRoot = path.resolve(import.meta.dir, "..");
    const binPath = path.join(repoRoot, "dist", "agent-remote");
    if (!fs.existsSync(binPath)) {
      const buildProc = Bun.spawnSync(["bun", "run", "compile"], {
        cwd: repoRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(buildProc.exitCode).toBe(0);
    }

    const emptyTmp = makeTempDir("ar-compiled-probe-");
    const proc = Bun.spawnSync([binPath, "probe"], {
      cwd: emptyTmp,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(proc.exitCode).toBe(0);
    const parsed = JSON.parse(proc.stdout.toString("utf8")) as {
      canEnforceNoneNetwork: boolean;
      support: { isSupported: boolean; availableMethods: string[] };
      backends: Array<{ backend: string }>;
    };
    expect(parsed.canEnforceNoneNetwork).toBe(true);
    expect(parsed.support.isSupported).toBe(true);
    expect(parsed.support.availableMethods).toContain("bubblewrap");
    expect(parsed.backends.some((b) => b.backend === "bubblewrap")).toBe(true);
  });
});
