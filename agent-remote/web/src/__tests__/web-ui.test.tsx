import { afterAll, afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Window } from "happy-dom";

// Register happy-dom globals BEFORE importing @testing-library/react so `screen` binds to document.body
const originalEventTarget = globalThis.EventTarget;
const originalEvent = globalThis.Event;
const originalCustomEvent = globalThis.CustomEvent;
const happyWindow = new Window({ url: "http://localhost:3000" });
{
  const g = globalThis as Record<string, unknown>;
  const w = happyWindow as unknown as Record<string, unknown>;
  const skip = new Set([
    "undefined",
    "NaN",
    "Infinity",
    "globalThis",
    "fetch",
    "Request",
    "Response",
    "Headers",
    "URL",
    "URLSearchParams",
    "AbortController",
    "AbortSignal",
    "ReadableStream",
    "WritableStream",
    "TransformStream",
    "TextEncoder",
    "TextDecoder",
    "crypto",
    "console",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "queueMicrotask",
    "structuredClone",
    "Buffer",
    "process",
    "Bun",
  ]);
  for (const key of Object.getOwnPropertyNames(happyWindow)) {
    if (skip.has(key)) continue;
    if (!(key in g) || key === "window" || key === "document" || key === "navigator") {
      try {
        g[key] = w[key];
      } catch {
        // Ignore read-only globals
      }
    }
  }
  g.window = happyWindow;
  g.document = happyWindow.document;
  g.navigator = happyWindow.navigator;
  g.EventTarget = happyWindow.EventTarget;
  g.Event = happyWindow.Event;
  g.CustomEvent = happyWindow.CustomEvent;
  g.scrollTo = () => {};
  g.getComputedStyle = happyWindow.getComputedStyle.bind(happyWindow);
  g.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0);
  g.cancelAnimationFrame = (id: number) => clearTimeout(id);
}

const { createMemoryHistory } = await import("@tanstack/react-router");
const { act, cleanup, fireEvent, render, screen, waitFor, within } = await import(
  "@testing-library/react"
);
const { createAuth } = await import("../../../src/auth/index.ts");
const { ensureDefaultAdmin } = await import("../../../src/db/bootstrap.ts");
const { openDatabase } = await import("../../../src/db/index.ts");
const { createWebApp } = await import("../../../src/web/app.ts");
const { App, createAppQueryClient } = await import("../App.tsx");
const { configureApiClient } = await import("../api.ts");

import type { RawAgentProbeResult } from "../../../src/agents/index.ts";
import type { DatabaseContext } from "../../../src/db/index.ts";

afterAll(async () => {
  await happyWindow.happyDOM.close();
  const g = globalThis as Record<string, unknown>;
  g.EventTarget = originalEventTarget;
  g.Event = originalEvent;
  g.CustomEvent = originalCustomEvent;
});

const tempDirs: string[] = [];
const openDbs: DatabaseContext[] = [];

afterEach(() => {
  cleanup();
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function generateTestEd25519PublicKey(comment = "test@local"): string {
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  const rawPub = der.subarray(der.length - 32);
  const typeBuf = Buffer.from("ssh-ed25519", "utf8");
  const lenType = Buffer.alloc(4);
  lenType.writeUInt32BE(typeBuf.length, 0);
  const lenKey = Buffer.alloc(4);
  lenKey.writeUInt32BE(rawPub.length, 0);
  const blob = Buffer.concat([lenType, typeBuf, lenKey, rawPub]);
  return `ssh-ed25519 ${blob.toString("base64")} ${comment}`;
}

function createAppWithCookieFetch(app: ReturnType<typeof createWebApp>) {
  const cookies = new Map<string, string>();

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const fullUrl = urlStr.startsWith("http") ? urlStr : `http://localhost:3000${urlStr}`;

    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (cookies.size > 0) {
      const cookieHeader = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
      headers.set("cookie", cookieHeader);
    }

    const req = new Request(fullUrl, {
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      headers,
      body: init?.body,
    });

    const res = await app.fetch(req);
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

  return { fetchImpl, cookies };
}

const DETERMINISTIC_AGENTS: RawAgentProbeResult[] = [
  {
    id: "claude",
    name: "Claude Code",
    installed: true,
    installationKind: "available",
    via: "executable",
    command: "/usr/local/bin/claude",
    version: "2.1.0",
    reason: null,
  },
  {
    id: "codex",
    name: "Codex",
    installed: true,
    installationKind: "available",
    via: "executable",
    command: "/usr/local/bin/codex",
    version: "1.4.0",
    reason: null,
  },
  {
    id: "kimi",
    name: "Kimi Code",
    installed: false,
    installationKind: "not_found",
    via: null,
    command: null,
    version: null,
    reason: null,
  },
];

describe("Web UI + Hono RPC integration", () => {
  it("completes full admin and user flows against real SQLite createWebApp", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-webui-test-"));
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, "test.db");

    const dbCtx = openDatabase(dbPath);
    openDbs.push(dbCtx);

    const auth = createAuth({
      db: dbCtx.db,
      baseURL: "http://localhost:3000",
    });

    const adminPassword = "AdminPassword123!";
    await ensureDefaultAdmin(dbCtx.db, auth, {
      adminUsername: "admin",
      adminPassword,
    });

    const webApp = createWebApp({
      db: dbCtx.db,
      auth,
      probeAgents: async () => DETERMINISTIC_AGENTS,
      resolveHostApiKey: () => null,
      loginRateLimit: { points: 50, durationSeconds: 60, blockDurationSeconds: 60 },
    });

    const { fetchImpl } = createAppWithCookieFetch(webApp);
    configureApiClient({ baseUrl: "http://localhost:3000", fetchImpl });

    const history = createMemoryHistory({ initialEntries: ["/"] });
    const queryClient = createAppQueryClient();

    render(<App history={history} queryClient={queryClient} />);

    // 1. Unauthenticated visit redirects to /login and shows login form
    await waitFor(() => {
      expect(screen.getByText("登录账号")).toBeTruthy();
    });

    // 2. Wrong password shows clear error alert
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "admin" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "WrongPassword!" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("登录失败");
    });

    // 3. Admin login succeeds and enters shadcn Sidebar layout with admin group visible
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: adminPassword } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    await waitFor(() => {
      expect(screen.getByTestId("admin-sidebar-group")).toBeTruthy();
      expect(screen.getByRole("heading", { name: "连接 Agent" })).toBeTruthy();
    });

    // 4. Navigate to /admin/users, create friend1, and disable codex for friend1
    fireEvent.click(screen.getByRole("link", { name: "用户管理" }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "用户管理" })).toBeTruthy();
      expect(screen.getByTestId("user-row-admin")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "创建用户" }));

    await waitFor(() => {
      expect(screen.getByLabelText("用户名")).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "friend1" } });
    fireEvent.change(screen.getByLabelText("初始密码"), { target: { value: "FriendPass123!" } });
    fireEvent.click(screen.getByRole("button", { name: /更多选项/ }));
    await waitFor(() => {
      expect(screen.getByLabelText("显示名（可选）")).toBeTruthy();
    });
    fireEvent.change(screen.getByLabelText("显示名（可选）"), { target: { value: "Friend One" } });
    fireEvent.click(screen.getByRole("button", { name: "创建账号" }));

    await waitFor(() => {
      expect(screen.getByTestId("user-row-friend1")).toBeTruthy();
    });

    // Toggle disabledAgents for friend1 (disable codex)
    const friendRow = screen.getByTestId("user-row-friend1");
    fireEvent.click(within(friendRow).getByRole("button", { name: "Agent 权限" }));

    await waitFor(() => {
      expect(screen.getByLabelText("允许用户使用 codex")).toBeTruthy();
    });

    fireEvent.click(screen.getByLabelText("允许用户使用 codex"));
    fireEvent.click(screen.getByRole("button", { name: "保存权限" }));

    await waitFor(() => {
      expect(within(screen.getByTestId("user-row-friend1")).getByText("codex")).toBeTruthy();
    });

    // 5. Navigate to /admin/agents, update publicSshHost, configure static API key for claude
    fireEvent.click(screen.getByRole("link", { name: "Agent 设置" }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Agent 设置" })).toBeTruthy();
      expect(screen.getByTestId("admin-agent-row-claude")).toBeTruthy();
      const input = screen.getByLabelText("对外 SSH 地址") as HTMLInputElement;
      expect(input.disabled).toBe(false);
      expect(input.value).toBe("localhost:2222");
    });

    const hostInput = screen.getByLabelText("对外 SSH 地址");
    fireEvent.change(hostInput, { target: { value: "ssh.demo.internal:2222" } });
    fireEvent.click(screen.getByRole("button", { name: "保存地址" }));

    await waitFor(() => {
      expect(screen.getByText("对外 SSH 地址已保存")).toBeTruthy();
    });

    // Verify Admin Agents page has NO manual API Key configuration button
    const claudeRow = screen.getByTestId("admin-agent-row-claude");
    expect(within(claudeRow).queryByRole("button", { name: /API Key/ })).toBeNull();

    // 6. Sign out as admin and sign in as friend1
    fireEvent.click(screen.getByRole("button", { name: "退出登录" }));

    await waitFor(() => {
      expect(screen.getByText("登录账号")).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "friend1" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "FriendPass123!" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    await waitFor(() => {
      expect(screen.getByTestId("agent-card-claude")).toBeTruthy();
    });

    // Admin sidebar group MUST NOT be visible to friend1
    expect(screen.queryByTestId("admin-sidebar-group")).toBeNull();

    // codex was disabled for friend1 so it MUST NOT appear
    expect(screen.queryByTestId("agent-card-codex")).toBeNull();

    // Click claude card to open connection sheet (progressive disclosure)
    fireEvent.click(screen.getByTestId("agent-card-claude"));

    await waitFor(() => {
      expect(screen.getByTestId("agent-connect-sheet-claude")).toBeTruthy();
    });

    const claudeSheet = screen.getByTestId("agent-connect-sheet-claude");
    expect(claudeSheet.textContent).toContain("ssh.demo.internal:2222");
    expect(claudeSheet.textContent).toContain("--user friend1");
    expect(claudeSheet.textContent).toContain("--agent claude");
    expect(claudeSheet.textContent).toContain("acpc -a remote-claude");
    expect(claudeSheet.textContent).toContain("acpc resume -a remote-claude");

    // Expand advanced options and toggle --tools sandbox
    fireEvent.click(within(claudeSheet).getByRole("button", { name: /高级选项/ }));
    await waitFor(() => {
      expect(within(claudeSheet).getByRole("button", { name: /远端沙盒/ })).toBeTruthy();
    });
    fireEvent.click(within(claudeSheet).getByRole("button", { name: /远端沙盒/ }));

    await waitFor(() => {
      expect(claudeSheet.textContent).toContain("--tools sandbox");
    });

    // Close sheet before testing dsh & lody tabs
    fireEvent.keyDown(claudeSheet, { key: "Escape" });

    // Switch to `dsh` tab, expand first-time setup bar, and verify DSH drawer commands
    fireEvent.click(screen.getByTestId("client-tab-dsh"));
    await waitFor(() => {
      expect(screen.getByTestId("setup-bar-dsh")).toBeTruthy();
    });
    fireEvent.click(within(screen.getByTestId("setup-bar-dsh")).getByRole("button"));
    await waitFor(() => {
      const barText = screen.getByTestId("setup-bar-dsh").textContent ?? "";
      expect(barText).toContain(
        "dsh plugin --profile web add @zaimokuza/dsh-acp-adapter github:AkaraChen/agent-share",
      );
      expect(barText).toContain(
        "dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter github:AkaraChen/agent-share",
      );
      expect(barText).toContain("ssh.demo.internal:2222");
      expect(barText).toContain("friend1");
    });

    fireEvent.click(screen.getByTestId("agent-card-claude"));
    await waitFor(() => {
      expect(screen.getByTestId("agent-connect-sheet-claude")).toBeTruthy();
    });
    const dshSheet = screen.getByTestId("agent-connect-sheet-claude");
    expect(dshSheet.textContent).toContain(
      "agent-remote connect --host ssh.demo.internal:2222 --user friend1 --agent claude",
    );
    fireEvent.click(within(dshSheet).getByRole("button", { name: /高级选项/ }));
    await waitFor(() => {
      expect(within(dshSheet).getByRole("button", { name: /远端沙盒/ })).toBeTruthy();
    });
    fireEvent.click(within(dshSheet).getByRole("button", { name: /远端沙盒/ }));
    await waitFor(() => {
      expect(dshSheet.textContent).toContain("--tools sandbox");
    });
    fireEvent.keyDown(dshSheet, { key: "Escape" });

    // Switch to `lody` tab, verify setup bar + Lody deep link & Custom ACP command
    fireEvent.click(screen.getByTestId("client-tab-lody"));
    await waitFor(() => {
      expect(screen.getByTestId("setup-bar-lody")).toBeTruthy();
    });
    const lodyBarText = screen.getByTestId("setup-bar-lody").textContent ?? "";
    expect(lodyBarText).toContain("https://api.lody.ai/install.sh");
    expect(lodyBarText).toContain("agent-remote login --host ssh.demo.internal:2222 --user friend1");

    fireEvent.click(screen.getByTestId("agent-card-claude"));
    await waitFor(() => {
      expect(screen.getByTestId("agent-connect-sheet-claude")).toBeTruthy();
    });
    const lodySheet = screen.getByTestId("agent-connect-sheet-claude");
    const lodyLink = within(lodySheet).getByRole("link", {
      name: /在 Lody 中打开 Custom ACP 配置/,
    }) as HTMLAnchorElement;
    expect(lodyLink.getAttribute("href")).toBe("lody://settings/agents?create=custom");
    expect(lodySheet.textContent).toContain("Claude Code (Remote)");
    expect(lodySheet.textContent).toContain(
      "agent-remote --host ssh.demo.internal:2222 --user friend1 --agent claude",
    );
    fireEvent.click(within(lodySheet).getByRole("button", { name: /高级选项/ }));
    await waitFor(() => {
      expect(within(lodySheet).getByRole("button", { name: /远端沙盒/ })).toBeTruthy();
    });
    fireEvent.click(within(lodySheet).getByRole("button", { name: /远端沙盒/ }));
    await waitFor(() => {
      expect(lodySheet.textContent).toContain("--tools sandbox");
    });
    fireEvent.keyDown(lodySheet, { key: "Escape" });

    // Direct navigation to /admin/users as non-admin must redirect to /connect
    await act(async () => {
      history.push("/admin/users");
    });
    await waitFor(() => {
      expect(history.location.pathname).toBe("/connect");
    });

    // 7. Navigate to /security, add an SSH public key, verify it appears, then delete it
    fireEvent.click(screen.getByRole("link", { name: "账号安全" }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "账号安全" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "新增 SSH 公钥" }));

    await waitFor(() => {
      expect(screen.getByLabelText("名称")).toBeTruthy();
    });

    const pubKey = generateTestEd25519PublicKey("friend1@laptop");
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "My Laptop" } });
    fireEvent.change(screen.getByLabelText("OpenSSH 公钥"), { target: { value: pubKey } });
    fireEvent.click(screen.getByRole("button", { name: "添加公钥" }));

    await waitFor(() => {
      expect(screen.getByText("My Laptop")).toBeTruthy();
      expect(screen.getByText(/^SHA256:/)).toBeTruthy();
    });

    // Delete SSH key via AlertDialog confirmation
    fireEvent.click(screen.getByRole("button", { name: "删除公钥 My Laptop" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "确认删除" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));

    await waitFor(
      () => {
        expect(screen.queryByText("My Laptop") === null).toBe(true);
      },
      { timeout: 5000 },
    );
  }, 30_000);
});
