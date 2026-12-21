import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hc } from "hono/client";
import {
  ACPC_INSTALL_UNIX,
  ACPC_INSTALL_WINDOWS,
  probeHostAgents,
  type RawAgentProbeResult,
} from "../src/agents/index.ts";
import { createAuth, verifyUserPassword } from "../src/auth/index.ts";
import { ensureDefaultAdmin } from "../src/db/bootstrap.ts";
import { acpSessionEvents, acpSessions, openDatabase } from "../src/db/index.ts";
import { createWebApp, type AppType } from "../src/web/index.ts";

// Valid syntactically-correct OpenSSH ed25519 public keys (wire format: uint32 len(11) + "ssh-ed25519" + uint32 len(32) + 32-byte key)
function makeTestEd25519PublicKey(seedByte: number, comment = "test@host"): string {
  const keyType = Buffer.from("ssh-ed25519", "ascii");
  const keyBytes = Buffer.alloc(32, seedByte);
  const blob = Buffer.alloc(4 + keyType.length + 4 + keyBytes.length);
  blob.writeUInt32BE(keyType.length, 0);
  keyType.copy(blob, 4);
  blob.writeUInt32BE(keyBytes.length, 4 + keyType.length);
  keyBytes.copy(blob, 4 + keyType.length + 4);
  return `ssh-ed25519 ${blob.toString("base64")} ${comment}`;
}

const MOCK_PROBED_AGENTS: RawAgentProbeResult[] = [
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
    version: "1.0.0",
    reason: null,
  },
  {
    id: "bottega",
    name: "Bottega",
    installed: true,
    installationKind: "available",
    via: "bundled",
    command: null,
    version: null,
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

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-remote-test-"));
  tempDirs.push(dir);
  return join(dir, "control-plane.db");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function extractCookieHeader(response: Response): string {
  const setCookies = response.headers.getSetCookie();
  return setCookies
    .map((raw) => raw.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair))
    .join("; ");
}

async function signInAs(
  app: ReturnType<typeof createWebApp>,
  username: string,
  password: string,
  extraHeaders?: Record<string, string>,
): Promise<{ response: Response; cookie: string }> {
  const response = await app.request("http://127.0.0.1:3000/api/auth/sign-in/username", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://127.0.0.1:3000",
      ...extraHeaders,
    },
    body: JSON.stringify({ username, password }),
  });
  return { response, cookie: extractCookieHeader(response) };
}

describe("Stage 1: Control Plane End-to-End", () => {
  test("embedded SQL migrations and default admin bootstrap are idempotent on real SQLite", async () => {
    const dbPath = createTempDbPath();
    const logs: string[] = [];

    // First boot on empty DB without explicit password -> generates strong password & logs it
    const first = openDatabase(dbPath);
    expect(first.appliedMigrations.length).toBeGreaterThanOrEqual(1);

    const auth1 = createAuth({
      db: first.db,
      baseURL: "http://127.0.0.1:3000",
      secret: "test-secret-0123456789abcdef0123456789abcdef",
    });

    const boot1 = await ensureDefaultAdmin(first.db, auth1, {
      adminPassword: "",
      logger: { info: (...args: unknown[]) => logs.push(args.map(String).join(" ")) },
    });

    expect(boot1.created).toBe(true);
    expect(boot1.username).toBe("admin");
    expect(boot1.generatedPassword).toBeDefined();
    expect(boot1.generatedPassword!.length).toBeGreaterThanOrEqual(24);
    expect(logs.some((line) => line.includes(boot1.generatedPassword!))).toBe(true);

    // Generated password works immediately with exported Argon2id verifier
    const verified = await verifyUserPassword(first.db, "admin", boot1.generatedPassword!);
    expect(verified).not.toBeNull();
    expect(verified?.role).toBe("admin");

    first.close();

    // Second boot on the same DB -> zero migrations applied, admin not recreated
    const second = openDatabase(dbPath);
    expect(second.appliedMigrations).toEqual([]);

    const auth2 = createAuth({
      db: second.db,
      baseURL: "http://127.0.0.1:3000",
      secret: "test-secret-0123456789abcdef0123456789abcdef",
    });

    const boot2 = await ensureDefaultAdmin(second.db, auth2);
    expect(boot2.created).toBe(false);
    expect(boot2.generatedPassword).toBeUndefined();

    // Verify preset acpSessions + acpSessionEvents composite unique (sessionId, seq)
    const now = new Date();
    second.db
      .insert(acpSessions)
      .values({
        id: "sess-1",
        userId: verified!.id,
        agentId: "claude",
        cwd: "/tmp",
        placement: "outside",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    second.db
      .insert(acpSessionEvents)
      .values({
        sessionId: "sess-1",
        seq: 1,
        eventJson: JSON.stringify({ type: "init" }),
        createdAt: now,
      })
      .run();

    expect(() => {
      second.db
        .insert(acpSessionEvents)
        .values({
          sessionId: "sess-1",
          seq: 1,
          eventJson: JSON.stringify({ type: "duplicate" }),
          createdAt: now,
        })
        .run();
    }).toThrow();

    second.close();
  });

  test("better-auth login success/failure and rate-limiter-flexible 429 enforcement", async () => {
    const dbPath = createTempDbPath();
    const dbCtx = openDatabase(dbPath);
    try {
      const auth = createAuth({
        db: dbCtx.db,
        baseURL: "http://127.0.0.1:3000",
        secret: "test-secret-0123456789abcdef0123456789abcdef",
      });
      await ensureDefaultAdmin(dbCtx.db, auth, { adminPassword: "AdminPassword123!" });

      const app = createWebApp({
        db: dbCtx.db,
        auth,
        probeAgents: async () => MOCK_PROBED_AGENTS,
        loginRateLimit: { points: 3, durationSeconds: 60, blockDurationSeconds: 60 },
      });

      // 1st attempt (from IP A): valid login succeeds
      const okLogin = await signInAs(app, "admin", "AdminPassword123!", {
        "x-forwarded-for": "10.0.0.1",
      });
      expect(okLogin.response.status).toBe(200);
      expect(okLogin.cookie).toContain("better-auth.session_token=");

      // 2nd & 3rd attempts (from IP B): invalid passwords fail with 401
      const fail1 = await signInAs(app, "admin", "WrongPassword!", {
        "x-forwarded-for": "10.0.0.2",
      });
      expect(fail1.response.status).toBe(401);

      const fail2 = await signInAs(app, "admin", "WrongPassword!", {
        "x-forwarded-for": "10.0.0.2",
      });
      expect(fail2.response.status).toBe(401);

      const fail3 = await signInAs(app, "admin", "WrongPassword!", {
        "x-forwarded-for": "10.0.0.2",
      });
      expect(fail3.response.status).toBe(401);

      // 4th attempt from IP B exceeds points=3 -> 429 Too Many Requests
      const rateLimited = await signInAs(app, "admin", "AdminPassword123!", {
        "x-forwarded-for": "10.0.0.2",
      });
      expect(rateLimited.response.status).toBe(429);
      expect(Number(rateLimited.response.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    } finally {
      dbCtx.close();
    }
  });

  test("Admin user lifecycle, RBAC 401/403, Argon2id shared verifier, agent disable intersection, and static API key placement", async () => {
    const dbPath = createTempDbPath();
    const dbCtx = openDatabase(dbPath);
    try {
      const auth = createAuth({
        db: dbCtx.db,
        baseURL: "http://127.0.0.1:3000",
        secret: "test-secret-0123456789abcdef0123456789abcdef",
      });
      await ensureDefaultAdmin(dbCtx.db, auth, { adminPassword: "AdminPassword123!" });

      const app = createWebApp({
        db: dbCtx.db,
        auth,
        probeAgents: async () => MOCK_PROBED_AGENTS,
      });

      // Unauthenticated requests -> 401
      expect((await app.request("http://127.0.0.1:3000/api/me")).status).toBe(401);
      expect((await app.request("http://127.0.0.1:3000/api/admin/users")).status).toBe(401);

      // Admin login
      const { cookie: adminCookie } = await signInAs(app, "admin", "AdminPassword123!");
      expect(adminCookie.length).toBeGreaterThan(0);

      // Use Hono RPC client `hc<AppType>` with custom fetch bound to app.request
      const adminClient = hc<AppType>("http://127.0.0.1:3000", {
        headers: { cookie: adminCookie },
        fetch: (input: RequestInfo | URL, init?: RequestInit) => app.request(input, init),
      });

      // Health check via typed RPC client
      const healthRes = await adminClient.api.health.$get();
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ ok: true });

      // Admin creates a regular user "alice"
      const createRes = await adminClient.api.admin.users.$post({
        json: {
          username: "alice",
          password: "AliceInitPassword1!",
          name: "Alice Dev",
          role: "user",
          disabledAgents: ["bottega"],
        },
      });
      expect(createRes.status).toBe(201);
      const createdBody = await createRes.json();
      expect("user" in createdBody).toBe(true);
      if (!("user" in createdBody)) throw new Error("Expected user in response");
      const aliceId = createdBody.user.id;
      expect(createdBody.user.username).toBe("alice");
      expect(createdBody.user.disabledAgents).toEqual(["bottega"]);

      // Exported Argon2id verifier validates alice directly (simulating Stage 3 ssh2)
      expect(await verifyUserPassword(dbCtx.db, "alice", "AliceInitPassword1!")).not.toBeNull();
      expect(await verifyUserPassword(dbCtx.db, "alice", "WrongPass")).toBeNull();

      // Alice logs in
      const { response: aliceSignInRes, cookie: aliceCookie } = await signInAs(
        app,
        "alice",
        "AliceInitPassword1!",
      );
      expect(aliceSignInRes.status).toBe(200);

      const aliceClient = hc<AppType>("http://127.0.0.1:3000", {
        headers: { cookie: aliceCookie },
        fetch: (input: RequestInfo | URL, init?: RequestInit) => app.request(input, init),
      });

      // Regular user attempting /api/admin/* -> 403 Forbidden
      const forbiddenRes = await aliceClient.api.admin.users.$get();
      expect(forbiddenRes.status).toBe(403);

      // Admin sets globalDisabledAgents = ["codex"], publicSshHost, and static API key for "claude" ONLY
      const secretApiKey = "sk-ant-secret-key-9876";
      const patchSettingsRes = await adminClient.api.admin.settings.$patch({
        json: {
          publicSshHost: "devbox.example.com:2222",
          globalDisabledAgents: ["codex"],
          agentApiConfigs: {
            claude: {
              provider: "anthropic",
              baseUrl: "https://api.anthropic.com",
              apiKey: secretApiKey,
            },
          },
        },
      });
      expect(patchSettingsRes.status).toBe(200);
      const settingsText = await patchSettingsRes.text();
      // Plaintext API key must NEVER be echoed in API responses
      expect(settingsText).not.toContain(secretApiKey);
      const settingsJson = JSON.parse(settingsText) as {
        settings: {
          publicSshHost: string;
          globalDisabledAgents: string[];
          agentApiConfigs: Record<
            string,
            { hasApiKey: boolean; apiKeyLast4: string | null; provider: string | null }
          >;
        };
      };
      expect(settingsJson.settings.publicSshHost).toBe("devbox.example.com:2222");
      expect(settingsJson.settings.agentApiConfigs.claude?.hasApiKey).toBe(true);
      expect(settingsJson.settings.agentApiConfigs.claude?.apiKeyLast4).toBe("9876");

      // GET /api/admin/settings also never echoes plaintext API key
      const getSettingsRes = await adminClient.api.admin.settings.$get();
      const getSettingsText = await getSettingsRes.text();
      expect(getSettingsText).not.toContain(secretApiKey);

      // Check /api/me for alice:
      // Installed: claude, codex, bottega (kimi not_found)
      // Global disabled: codex
      // Alice disabled: bottega
      // Effective: [claude] with agentPlacement ["outside", "inside"] (has static API key)
      const aliceMeRes = await aliceClient.api.me.$get();
      expect(aliceMeRes.status).toBe(200);
      const aliceMe = await aliceMeRes.json();
      expect(aliceMe.effectiveAgents.map((a) => a.id)).toEqual(["claude"]);
      expect(aliceMe.effectiveAgents[0]?.agentPlacement).toEqual(["outside", "inside"]);

      // Now re-enable bottega for alice (no static API key -> subscription mode -> ["outside"] only)
      const updateDisabledRes = await adminClient.api.admin.users[":userId"][
        "disabled-agents"
      ].$put({
        param: { userId: aliceId },
        json: { disabledAgents: [] },
      });
      expect(updateDisabledRes.status).toBe(200);

      const aliceMeAfter = await (await aliceClient.api.me.$get()).json();
      const byId = Object.fromEntries(aliceMeAfter.effectiveAgents.map((a) => [a.id, a]));
      expect(Object.keys(byId).sort()).toEqual(["bottega", "claude"]);
      expect(byId.claude?.agentPlacement).toEqual(["outside", "inside"]);
      expect(byId.bottega?.agentPlacement).toEqual(["outside"]);

      // Clear claude's static API key -> reverts to ["outside"] only
      await adminClient.api.admin.settings.$patch({
        json: {
          agentApiConfigs: {
            claude: { apiKey: null },
          },
        },
      });
      const aliceMeNoKey = await (await aliceClient.api.me.$get()).json();
      const claudeAfterClear = aliceMeNoKey.effectiveAgents.find((a) => a.id === "claude");
      expect(claudeAfterClear?.agentPlacement).toEqual(["outside"]);

      // Alice changes her own password -> Argon2id verifier immediately accepts new password
      const changePwRes = await aliceClient.api.me.password.$post({
        json: {
          currentPassword: "AliceInitPassword1!",
          newPassword: "AliceNewPassword2!",
        },
      });
      expect(changePwRes.status).toBe(200);
      expect(await verifyUserPassword(dbCtx.db, "alice", "AliceInitPassword1!")).toBeNull();
      expect(await verifyUserPassword(dbCtx.db, "alice", "AliceNewPassword2!")).not.toBeNull();

      // Admin resets alice's password -> Argon2id verifier accepts reset password
      const resetPwRes = await adminClient.api.admin.users[":userId"].password.$post({
        param: { userId: aliceId },
        json: { password: "AdminResetPassword3!" },
      });
      expect(resetPwRes.status).toBe(200);
      expect(await verifyUserPassword(dbCtx.db, "alice", "AdminResetPassword3!")).not.toBeNull();

      // Admin bans alice -> active session is invalidated (401) and verifyUserPassword rejects her
      const banRes = await adminClient.api.admin.users[":userId"].ban.$patch({
        param: { userId: aliceId },
        json: { banned: true, banReason: "Suspended" },
      });
      expect(banRes.status).toBe(200);
      expect((await aliceClient.api.me.$get()).status).toBe(401);
      expect(await verifyUserPassword(dbCtx.db, "alice", "AdminResetPassword3!")).toBeNull();

      // Admin unbans alice -> verifyUserPassword accepts her again
      const unbanRes = await adminClient.api.admin.users[":userId"].ban.$patch({
        param: { userId: aliceId },
        json: { banned: false },
      });
      expect(unbanRes.status).toBe(200);
      expect(await verifyUserPassword(dbCtx.db, "alice", "AdminResetPassword3!")).not.toBeNull();

      // Admin deletes alice
      const delRes = await adminClient.api.admin.users[":userId"].$delete({
        param: { userId: aliceId },
      });
      expect(delRes.status).toBe(200);
      expect(await verifyUserPassword(dbCtx.db, "alice", "AdminResetPassword3!")).toBeNull();
    } finally {
      dbCtx.close();
    }
  });

  test("User SSH public key CRUD (with format validation) and acpc dual-platform snippets", async () => {
    const dbPath = createTempDbPath();
    const dbCtx = openDatabase(dbPath);
    try {
      const auth = createAuth({
        db: dbCtx.db,
        baseURL: "http://127.0.0.1:3000",
        secret: "test-secret-0123456789abcdef0123456789abcdef",
      });
      await ensureDefaultAdmin(dbCtx.db, auth, { adminPassword: "AdminPassword123!" });

      const app = createWebApp({
        db: dbCtx.db,
        auth,
        probeAgents: async () => MOCK_PROBED_AGENTS,
      });

      const { cookie: adminCookie } = await signInAs(app, "admin", "AdminPassword123!");
      const client = hc<AppType>("http://127.0.0.1:3000", {
        headers: { cookie: adminCookie },
        fetch: (input: RequestInfo | URL, init?: RequestInit) => app.request(input, init),
      });

      // Configure publicSshHost
      await client.api.admin.settings.$patch({
        json: { publicSshHost: "ssh.mybox.internal:2222" },
      });

      // Invalid SSH key is rejected with 400
      const badKeyRes = await client.api.me["ssh-keys"].$post({
        json: {
          label: "Bad Key",
          publicKey: "not-a-valid-ssh-key",
        },
      });
      expect(badKeyRes.status).toBe(400);

      // Valid OpenSSH ed25519 key is accepted
      const key1 = makeTestEd25519PublicKey(0x42, "laptop@local");
      const addKeyRes = await client.api.me["ssh-keys"].$post({
        json: {
          label: "My Laptop",
          publicKey: key1,
        },
      });
      expect(addKeyRes.status).toBe(201);
      const added = await addKeyRes.json();
      expect("sshKey" in added).toBe(true);
      if (!("sshKey" in added)) throw new Error("Expected sshKey");
      expect(added.sshKey.fingerprint.startsWith("SHA256:")).toBe(true);

      // Duplicate key for same user is rejected with 409
      const dupKeyRes = await client.api.me["ssh-keys"].$post({
        json: {
          label: "My Laptop Dup",
          publicKey: key1,
        },
      });
      expect(dupKeyRes.status).toBe(409);

      // List keys
      const listRes = await client.api.me["ssh-keys"].$get();
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json();
      expect(listBody.sshKeys.length).toBe(1);
      expect(listBody.sshKeys[0]?.label).toBe("My Laptop");

      // Delete key
      const deleteKeyRes = await client.api.me["ssh-keys"][":keyId"].$delete({
        param: { keyId: added.sshKey.id },
      });
      expect(deleteKeyRes.status).toBe(200);

      const listAfterDel = await (await client.api.me["ssh-keys"].$get()).json();
      expect(listAfterDel.sshKeys.length).toBe(0);

      // Generate acpc snippets
      const snippetsRes = await client.api.me["acpc-snippets"].$get();
      expect(snippetsRes.status).toBe(200);
      const { snippets } = await snippetsRes.json();

      expect(snippets.publicSshHost).toBe("ssh.mybox.internal:2222");
      expect(snippets.username).toBe("admin");
      expect(snippets.install.unix).toBe(ACPC_INSTALL_UNIX);
      expect(snippets.install.windows).toBe(ACPC_INSTALL_WINDOWS);
      expect(snippets.agents.length).toBe(3); // claude, codex, bottega

      const claudeSnippet = snippets.agents.find((a) => a.agentId === "claude");
      expect(claudeSnippet).toBeDefined();
      expect(claudeSnippet!.addCommand).toContain("acpc add --slug remote-claude");
      expect(claudeSnippet!.addCommand).toContain('--name "Claude Code (Remote)"');
      expect(claudeSnippet!.addCommand).toContain("agent-remote");
      expect(claudeSnippet!.addCommand).toContain("--host ssh.mybox.internal:2222");
      expect(claudeSnippet!.addCommand).toContain("--user admin");
      expect(claudeSnippet!.addCommand).toContain("--agent claude");
      expect(claudeSnippet!.runCommand).toBe("acpc -a remote-claude");
    } finally {
      dbCtx.close();
    }
  });

  test("real @botiverse/oar host probe discovers defaultRuntimes without throwing", async () => {
    const probed = await probeHostAgents({ timeoutMs: 3000 });
    expect(probed.length).toBeGreaterThan(0);
    // Bundled bottega runtime is always present in @botiverse/oar defaultRuntimes
    const bottega = probed.find((a) => a.id === "bottega");
    expect(bottega).toBeDefined();
    expect(bottega?.installed).toBe(true);
    expect(bottega?.via).toBe("bundled");
  });
});
