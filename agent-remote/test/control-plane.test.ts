import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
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
import { resolveHostStaticApiKeyForAgent } from "../src/credentials/index.ts";
import { ensureDefaultAdmin } from "../src/db/bootstrap.ts";
import { acpSessionEvents, acpSessions, openDatabase } from "../src/db/index.ts";
import { createWebApp, type AppType } from "../src/web/index.ts";

/**
 * Generates a cryptographically valid OpenSSH Ed25519 public key using Node/Bun crypto.
 */
function generateRealEd25519PublicKey(comment = "test@host"): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const rawPub32 = spkiDer.subarray(spkiDer.length - 32);
  const keyType = Buffer.from("ssh-ed25519", "ascii");
  const blob = Buffer.alloc(4 + keyType.length + 4 + rawPub32.length);
  blob.writeUInt32BE(keyType.length, 0);
  keyType.copy(blob, 4);
  blob.writeUInt32BE(rawPub32.length, 4 + keyType.length);
  rawPub32.copy(blob, 4 + keyType.length + 4);
  return `ssh-ed25519 ${blob.toString("base64")} ${comment}`;
}

/**
 * Generates a malformed Ed25519 public key blob (wrong key length: 16 bytes instead of 32).
 */
function makeMalformedEd25519PublicKey(): string {
  const keyType = Buffer.from("ssh-ed25519", "ascii");
  const badBytes = Buffer.alloc(16, 0x42);
  const blob = Buffer.alloc(4 + keyType.length + 4 + badBytes.length);
  blob.writeUInt32BE(keyType.length, 0);
  keyType.copy(blob, 4);
  blob.writeUInt32BE(badBytes.length, 4 + keyType.length);
  badBytes.copy(blob, 4 + keyType.length + 4);
  return `ssh-ed25519 ${blob.toString("base64")} fake@host`;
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
  test("embedded Drizzle migrations, admin bootstrap idempotency, and persistent authSecret across restarts", async () => {
    const dbPath = createTempDbPath();
    const logs: string[] = [];

    // Ensure no env auth secret overrides DB-persisted secret
    const prevAuthSecret = process.env.AGENT_REMOTE_AUTH_SECRET;
    const prevBetterAuthSecret = process.env.BETTER_AUTH_SECRET;
    delete process.env.AGENT_REMOTE_AUTH_SECRET;
    delete process.env.BETTER_AUTH_SECRET;

    try {
      // First boot on empty DB without explicit password or secret
      const first = openDatabase(dbPath);
      const auth1 = createAuth({
        db: first.db,
        baseURL: "http://127.0.0.1:3000",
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

      // Sign in before restart and obtain session cookie
      const app1 = createWebApp({
        db: first.db,
        auth: auth1,
        probeAgents: async () => MOCK_PROBED_AGENTS,
      });
      const { response: signInRes, cookie: preRestartCookie } = await signInAs(
        app1,
        "admin",
        boot1.generatedPassword!,
      );
      expect(signInRes.status).toBe(200);
      expect(preRestartCookie).toContain("better-auth.session_token=");

      // Anonymous public sign-up must be disabled (400 or 403)
      const publicSignUpRes = await app1.request("http://127.0.0.1:3000/api/auth/sign-up/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://127.0.0.1:3000",
        },
        body: JSON.stringify({
          name: "Attacker",
          email: "attacker@example.com",
          password: "AttackerPassword123!",
          username: "attacker",
        }),
      });
      expect([400, 403]).toContain(publicSignUpRes.status);

      first.close();

      // Second boot (simulated process restart) with NO env secret
      const second = openDatabase(dbPath);
      const auth2 = createAuth({
        db: second.db,
        baseURL: "http://127.0.0.1:3000",
      });

      const boot2 = await ensureDefaultAdmin(second.db, auth2);
      expect(boot2.created).toBe(false);
      expect(boot2.generatedPassword).toBeUndefined();

      // Cookie issued before restart MUST remain valid after restart
      const app2 = createWebApp({
        db: second.db,
        auth: auth2,
        probeAgents: async () => MOCK_PROBED_AGENTS,
      });
      const meAfterRestart = await app2.request("http://127.0.0.1:3000/api/me", {
        headers: { cookie: preRestartCookie },
      });
      expect(meAfterRestart.status).toBe(200);
      const meBody = (await meAfterRestart.json()) as { user: { username: string } };
      expect(meBody.user.username).toBe("admin");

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
    } finally {
      if (prevAuthSecret !== undefined) process.env.AGENT_REMOTE_AUTH_SECRET = prevAuthSecret;
      if (prevBetterAuthSecret !== undefined) process.env.BETTER_AUTH_SECRET = prevBetterAuthSecret;
    }
  });

  test("login rate limiter ignores spoofed X-Forwarded-For by default and isolates different accounts", async () => {
    const dbPath = createTempDbPath();
    const dbCtx = openDatabase(dbPath);
    try {
      const auth = createAuth({
        db: dbCtx.db,
        baseURL: "http://127.0.0.1:3000",
      });
      await ensureDefaultAdmin(dbCtx.db, auth, { adminPassword: "AdminPassword123!" });

      // Create a second user "bob" to verify per-account isolation
      await auth.api.createUser({
        body: {
          name: "Bob",
          email: "bob@agent-remote.local",
          password: "BobPassword123!",
          role: "user",
          data: { username: "bob", displayUsername: "bob", disabledAgents: "[]" },
        },
      });

      const app = createWebApp({
        db: dbCtx.db,
        auth,
        probeAgents: async () => MOCK_PROBED_AGENTS,
        // trustProxy defaults to false
        loginRateLimit: { points: 3, durationSeconds: 60, blockDurationSeconds: 60 },
      });

      // 3 failed attempts for "admin" with DIFFERENT spoofed X-Forwarded-For headers
      for (let i = 1; i <= 3; i++) {
        const fail = await signInAs(app, "admin", "WrongPassword!", {
          "x-forwarded-for": `203.0.113.${i}`,
        });
        expect(fail.response.status).toBe(401);
      }

      // 4th attempt for "admin" with yet another spoofed IP MUST STILL be rate-limited (429)
      const rateLimited = await signInAs(app, "admin", "AdminPassword123!", {
        "x-forwarded-for": "203.0.113.99",
      });
      expect(rateLimited.response.status).toBe(429);
      expect(Number(rateLimited.response.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

      // Different user "bob" on the same connection is NOT locked out
      const bobSignIn = await signInAs(app, "bob", "BobPassword123!");
      expect(bobSignIn.response.status).toBe(200);
      expect(bobSignIn.cookie).toContain("better-auth.session_token=");
    } finally {
      dbCtx.close();
    }
  });

  test("Admin user lifecycle via better-auth API, RBAC 401/403, Argon2id verifier, agent disable intersection, and static API key placement", async () => {
    const dbPath = createTempDbPath();
    const dbCtx = openDatabase(dbPath);
    try {
      const auth = createAuth({
        db: dbCtx.db,
        baseURL: "http://127.0.0.1:3000",
      });
      await ensureDefaultAdmin(dbCtx.db, auth, { adminPassword: "AdminPassword123!" });

      const fakeHome = mkdtempSync(join(tmpdir(), "ar-cp-home-"));
      tempDirs.push(fakeHome);
      // Seed ONLY an OAuth subscription file for claude -> must be ignored (["outside"] only)
      mkdirSync(join(fakeHome, ".claude"), { recursive: true });
      writeFileSync(
        join(fakeHome, ".claude", ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: "oauth-sub-token-must-be-ignored",
            expiresAt: "2099-01-01T00:00:00Z",
          },
        }),
      );

      const app = createWebApp({
        db: dbCtx.db,
        auth,
        probeAgents: async () => MOCK_PROBED_AGENTS,
        resolveHostApiKey: (agentId) =>
          resolveHostStaticApiKeyForAgent(agentId, { homeDir: fakeHome, ignoreEnv: true }),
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

      // Admin sets globalDisabledAgents = ["codex"] and publicSshHost
      const patchSettingsRes = await adminClient.api.admin.settings.$patch({
        json: {
          publicSshHost: "devbox.example.com:2222",
          globalDisabledAgents: ["codex"],
        },
      });
      expect(patchSettingsRes.status).toBe(200);
      const settingsText = await patchSettingsRes.text();
      const settingsJson = JSON.parse(settingsText) as {
        settings: {
          publicSshHost: string;
          globalDisabledAgents: string[];
        };
      };
      expect(settingsJson.settings.publicSshHost).toBe("devbox.example.com:2222");
      expect(settingsJson.settings.globalDisabledAgents).toEqual(["codex"]);

      // GET /api/admin/settings never exposes authSecret or legacy agentApiConfigs
      const getSettingsRes = await adminClient.api.admin.settings.$get();
      const getSettingsText = await getSettingsRes.text();
      expect(getSettingsText).not.toContain("authSecret");
      expect(getSettingsText).not.toContain("agentApiConfigs");

      // With ONLY OAuth credentials in fakeHome, claude MUST stay ["outside"] only
      const aliceMeOauthOnly = await (await aliceClient.api.me.$get()).json();
      expect(aliceMeOauthOnly.effectiveAgents.map((a) => a.id)).toEqual(["claude"]);
      expect(aliceMeOauthOnly.effectiveAgents[0]?.agentPlacement).toEqual(["outside"]);

      // Write a static API key into fakeHome/.claude.json -> claude automatically unlocks ["outside", "inside"]
      writeFileSync(
        join(fakeHome, ".claude.json"),
        JSON.stringify({ primaryApiKey: "sk-ant-api03-control-plane-9876" }),
      );

      // Check /api/me for alice:
      // Installed: claude, codex, bottega (kimi not_found)
      // Global disabled: codex
      // Alice disabled: bottega
      // Effective: [claude] with agentPlacement ["outside", "inside"] (host static API key detected)
      const aliceMeRes = await aliceClient.api.me.$get();
      expect(aliceMeRes.status).toBe(200);
      const aliceMe = await aliceMeRes.json();
      expect(aliceMe.effectiveAgents.map((a) => a.id)).toEqual(["claude"]);
      expect(aliceMe.effectiveAgents[0]?.agentPlacement).toEqual(["outside", "inside"]);

      // Re-enable bottega for alice (no static API key -> ["outside"] only)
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

      // Remove fakeHome/.claude.json -> claude reverts to ["outside"] only
      rmSync(join(fakeHome, ".claude.json"), { force: true });
      const aliceMeNoKey = await (await aliceClient.api.me.$get()).json();
      const claudeAfterClear = aliceMeNoKey.effectiveAgents.find((a) => a.id === "claude");
      expect(claudeAfterClear?.agentPlacement).toEqual(["outside"]);

      // Alice changes her own password via better-auth -> Argon2id verifier accepts new password
      const changePwRes = await aliceClient.api.me.password.$post({
        json: {
          currentPassword: "AliceInitPassword1!",
          newPassword: "AliceNewPassword2!",
        },
      });
      expect(changePwRes.status).toBe(200);
      expect(await verifyUserPassword(dbCtx.db, "alice", "AliceInitPassword1!")).toBeNull();
      expect(await verifyUserPassword(dbCtx.db, "alice", "AliceNewPassword2!")).not.toBeNull();

      // Admin resets alice's password via better-auth -> Argon2id verifier accepts reset password
      const resetPwRes = await adminClient.api.admin.users[":userId"].password.$post({
        param: { userId: aliceId },
        json: { password: "AdminResetPassword3!" },
      });
      expect(resetPwRes.status).toBe(200);
      expect(await verifyUserPassword(dbCtx.db, "alice", "AdminResetPassword3!")).not.toBeNull();

      // Admin bans alice via better-auth -> active session invalidated (401) & verifyUserPassword rejects
      const banRes = await adminClient.api.admin.users[":userId"].ban.$patch({
        param: { userId: aliceId },
        json: { banned: true, banReason: "Suspended" },
      });
      expect(banRes.status).toBe(200);
      expect((await aliceClient.api.me.$get()).status).toBe(401);
      expect(await verifyUserPassword(dbCtx.db, "alice", "AdminResetPassword3!")).toBeNull();

      // Admin unbans alice via better-auth -> verifyUserPassword accepts her again
      const unbanRes = await adminClient.api.admin.users[":userId"].ban.$patch({
        param: { userId: aliceId },
        json: { banned: false },
      });
      expect(unbanRes.status).toBe(200);
      expect(await verifyUserPassword(dbCtx.db, "alice", "AdminResetPassword3!")).not.toBeNull();

      // Admin deletes alice via better-auth
      const delRes = await adminClient.api.admin.users[":userId"].$delete({
        param: { userId: aliceId },
      });
      expect(delRes.status).toBe(200);
      expect(await verifyUserPassword(dbCtx.db, "alice", "AdminResetPassword3!")).toBeNull();
    } finally {
      dbCtx.close();
    }
  });

  test("User SSH public key CRUD with ssh2.utils.parseKey validation and acpc dual-platform snippets", async () => {
    const dbPath = createTempDbPath();
    const dbCtx = openDatabase(dbPath);
    try {
      const auth = createAuth({
        db: dbCtx.db,
        baseURL: "http://127.0.0.1:3000",
      });
      await ensureDefaultAdmin(dbCtx.db, auth, { adminPassword: "AdminPassword123!" });

      const fakeHome = mkdtempSync(join(tmpdir(), "ar-cp-home-"));
      tempDirs.push(fakeHome);
      // Seed ONLY an OAuth subscription file for claude -> must be ignored (["outside"] only)
      mkdirSync(join(fakeHome, ".claude"), { recursive: true });
      writeFileSync(
        join(fakeHome, ".claude", ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: "oauth-sub-token-must-be-ignored",
            expiresAt: "2099-01-01T00:00:00Z",
          },
        }),
      );

      const app = createWebApp({
        db: dbCtx.db,
        auth,
        probeAgents: async () => MOCK_PROBED_AGENTS,
        resolveHostApiKey: (agentId) =>
          resolveHostStaticApiKeyForAgent(agentId, { homeDir: fakeHome, ignoreEnv: true }),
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

      // Completely invalid string is rejected with 400
      const badKeyRes = await client.api.me["ssh-keys"].$post({
        json: {
          label: "Bad Key",
          publicKey: "not-a-valid-ssh-key",
        },
      });
      expect(badKeyRes.status).toBe(400);

      // Malformed/truncated Ed25519 key blob is rejected by ssh2.utils.parseKey with 400
      const malformedEd25519Res = await client.api.me["ssh-keys"].$post({
        json: {
          label: "Malformed Ed25519",
          publicKey: makeMalformedEd25519PublicKey(),
        },
      });
      expect(malformedEd25519Res.status).toBe(400);

      // Real crypto.generateKeyPairSync("ed25519") public key is accepted
      const realKey = generateRealEd25519PublicKey("laptop@local");
      const addKeyRes = await client.api.me["ssh-keys"].$post({
        json: {
          label: "My Laptop",
          publicKey: realKey,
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
          publicKey: realKey,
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
    const bottega = probed.find((a) => a.id === "bottega");
    expect(bottega).toBeDefined();
    expect(bottega?.installed).toBe(true);
    expect(bottega?.via).toBe("bundled");
  });

  test("SQLite DB files (and -wal/-shm when present) are restricted to 0600 on non-Windows", () => {
    if (process.platform === "win32") return;
    const dbPath = createTempDbPath();
    const dbCtx = openDatabase(dbPath);
    try {
      expect(existsSync(dbPath)).toBe(true);
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        const companion = `${dbPath}${suffix}`;
        if (existsSync(companion)) {
          expect(statSync(companion).mode & 0o777).toBe(0o600);
        }
      }
    } finally {
      dbCtx.close();
    }
  });

  test("dual-layer login rate limit isolates client IPs, blocks per-IP username spray, and enforces CSRF + security headers", async () => {
    const dbPath = createTempDbPath();
    const dbCtx = openDatabase(dbPath);
    try {
      const auth = createAuth({
        db: dbCtx.db,
        baseURL: "http://127.0.0.1:3000",
      });
      await ensureDefaultAdmin(dbCtx.db, auth, { adminPassword: "AdminPassword123!" });

      const app = createWebApp({
        db: dbCtx.db,
        auth,
        probeAgents: async () => MOCK_PROBED_AGENTS,
        loginRateLimit: {
          points: 2,
          ipPoints: 4,
          durationSeconds: 60,
          blockDurationSeconds: 60,
          resolveClientIp: (c) => c.req.header("x-test-remote-ip") ?? "127.0.0.1",
        },
      });

      // 1. Security headers present on responses
      const healthRes = await app.request("http://127.0.0.1:3000/api/health");
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get("x-frame-options")).toBe("DENY");
      expect(healthRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(healthRes.headers.get("referrer-policy")).toBe("no-referrer");

      // 2. IP A triggers account lockout on "admin"
      for (let i = 0; i < 2; i++) {
        const fail = await signInAs(app, "admin", "WrongPassword!", {
          "x-test-remote-ip": "198.51.100.10",
        });
        expect(fail.response.status).toBe(401);
      }
      const lockedA = await signInAs(app, "admin", "AdminPassword123!", {
        "x-test-remote-ip": "198.51.100.10",
      });
      expect(lockedA.response.status).toBe(429);

      // IP B is NOT affected by IP A's lockout and logs in with 200
      const okB = await signInAs(app, "admin", "AdminPassword123!", {
        "x-test-remote-ip": "198.51.100.20",
      });
      expect(okB.response.status).toBe(200);
      const adminCookie = okB.cookie;
      expect(adminCookie).toContain("better-auth.session_token=");

      // 3. Same IP spraying different random usernames hits ipPoints (4) and returns 429
      for (let i = 0; i < 4; i++) {
        const spray = await signInAs(app, `random_spray_${i}`, "WrongPassword!", {
          "x-test-remote-ip": "198.51.100.30",
        });
        expect(spray.response.status).toBe(401);
      }
      const sprayBlocked = await signInAs(app, "random_spray_4", "WrongPassword!", {
        "x-test-remote-ip": "198.51.100.30",
      });
      expect(sprayBlocked.response.status).toBe(429);

      // 4. CSRF protection: cross-origin Origin & Sec-Fetch-Site: cross-site rejected with 403
      for (const badOrigin of ["http://127.0.0.1:8088", "https://evil.example"]) {
        const badSignIn = await app.request("http://127.0.0.1:3000/api/auth/sign-in/username", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: badOrigin,
            "x-test-remote-ip": "198.51.100.40",
          },
          body: JSON.stringify({ username: "admin", password: "AdminPassword123!" }),
        });
        expect(badSignIn.status).toBe(403);

        const badSettings = await app.request("http://127.0.0.1:3000/api/admin/settings", {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            cookie: adminCookie,
            origin: badOrigin,
          },
          body: JSON.stringify({ publicSshHost: "evil.example:2222" }),
        });
        expect(badSettings.status).toBe(403);
      }

      const crossSiteSignIn = await app.request("http://127.0.0.1:3000/api/auth/sign-in/username", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "sec-fetch-site": "cross-site",
          "x-test-remote-ip": "198.51.100.40",
        },
        body: JSON.stringify({ username: "admin", password: "AdminPassword123!" }),
      });
      expect(crossSiteSignIn.status).toBe(403);

      const crossSiteSettings = await app.request("http://127.0.0.1:3000/api/admin/settings", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: adminCookie,
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ publicSshHost: "evil.example:2222" }),
      });
      expect(crossSiteSettings.status).toBe(403);

      // Same-origin Origin succeeds with 200
      const sameOriginSettings = await app.request("http://127.0.0.1:3000/api/admin/settings", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: adminCookie,
          origin: "http://127.0.0.1:3000",
        },
        body: JSON.stringify({ publicSshHost: "safe.example:2222" }),
      });
      expect(sameOriginSettings.status).toBe(200);

      // Origin: "null" MUST return 403
      const nullOriginSettings = await app.request("http://127.0.0.1:3000/api/admin/settings", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: adminCookie,
          origin: "null",
        },
        body: JSON.stringify({ publicSshHost: "evil.example:2222" }),
      });
      expect(nullOriginSettings.status).toBe(403);
    } finally {
      dbCtx.close();
    }
  });

  test("reverse-proxy / tunnel CSRF & better-auth dynamic trustedOrigins allow zero-config cloudflared and loopback tailscale serve while blocking spoofed X-Forwarded-Host", async () => {
    const dbPath = createTempDbPath();
    const dbCtx = openDatabase(dbPath);
    try {
      // 1. Zero-config cloudflared style (TLS-terminating tunnel preserving Host)
      const cfAuth = createAuth({
        db: dbCtx.db,
        baseURL: "http://127.0.0.1:3000",
      });
      await ensureDefaultAdmin(dbCtx.db, cfAuth, { adminPassword: "AdminPassword123!" });

      const cfApp = createWebApp({
        db: dbCtx.db,
        auth: cfAuth,
        probeAgents: async () => MOCK_PROBED_AGENTS,
      });

      const cfSignInRes = await cfApp.request(
        "http://my-tunnel.trycloudflare.com/api/auth/sign-in/username",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://my-tunnel.trycloudflare.com",
            "sec-fetch-site": "same-origin",
          },
          body: JSON.stringify({ username: "admin", password: "AdminPassword123!" }),
        },
      );
      expect(cfSignInRes.status).toBe(200);
      const cfCookie = extractCookieHeader(cfSignInRes);
      expect(cfCookie).toContain("better-auth.session_token=");

      const cfSettingsRes = await cfApp.request(
        "http://my-tunnel.trycloudflare.com/api/admin/settings",
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            cookie: cfCookie,
            origin: "https://my-tunnel.trycloudflare.com",
            "sec-fetch-site": "same-origin",
          },
          body: JSON.stringify({ publicSshHost: "tunnel.example:2222" }),
        },
      );
      expect(cfSettingsRes.status).toBe(200);

      const cfSignOutRes = await cfApp.request(
        "http://my-tunnel.trycloudflare.com/api/auth/sign-out",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: cfCookie,
            origin: "https://my-tunnel.trycloudflare.com",
            "sec-fetch-site": "same-origin",
          },
          body: "{}",
        },
      );
      expect(cfSignOutRes.status).toBe(200);

      // 2. Zero-config tailscale serve style (loopback peer rewriting Host: 127.0.0.1:3000 + X-Forwarded-Host/Proto)
      const tsAuth = createAuth({
        db: dbCtx.db,
        baseURL: "http://127.0.0.1:3000",
        isLoopbackRequest: () => true,
      });
      const tsApp = createWebApp({
        db: dbCtx.db,
        auth: tsAuth,
        probeAgents: async () => MOCK_PROBED_AGENTS,
        isLoopbackRequest: () => true,
      });

      const tsSignInRes = await tsApp.request(
        "http://127.0.0.1:3000/api/auth/sign-in/username",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-host": "mybox.tail1234.ts.net",
            "x-forwarded-proto": "https",
            origin: "https://mybox.tail1234.ts.net",
            "sec-fetch-site": "same-origin",
          },
          body: JSON.stringify({ username: "admin", password: "AdminPassword123!" }),
        },
      );
      expect(tsSignInRes.status).toBe(200);
      const tsCookie = extractCookieHeader(tsSignInRes);
      expect(tsCookie).toContain("better-auth.session_token=");

      const tsSettingsRes = await tsApp.request("http://127.0.0.1:3000/api/admin/settings", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: tsCookie,
          "x-forwarded-host": "mybox.tail1234.ts.net",
          "x-forwarded-proto": "https",
          origin: "https://mybox.tail1234.ts.net",
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({ publicSshHost: "mybox.tail1234.ts.net:2222" }),
      });
      expect(tsSettingsRes.status).toBe(200);

      const tsSignOutRes = await tsApp.request("http://127.0.0.1:3000/api/auth/sign-out", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: tsCookie,
          "x-forwarded-host": "mybox.tail1234.ts.net",
          "x-forwarded-proto": "https",
          origin: "https://mybox.tail1234.ts.net",
          "sec-fetch-site": "same-origin",
        },
        body: "{}",
      });
      expect(tsSignOutRes.status).toBe(200);

      // 3. Untrusted external peer (isLoopbackRequest: false, trustProxy: false) spoofing X-Forwarded-Host -> 403
      const extAuth = createAuth({
        db: dbCtx.db,
        baseURL: "http://127.0.0.1:3000",
        trustProxy: false,
        isLoopbackRequest: () => false,
      });
      const extApp = createWebApp({
        db: dbCtx.db,
        auth: extAuth,
        probeAgents: async () => MOCK_PROBED_AGENTS,
        trustProxy: false,
        isLoopbackRequest: () => false,
      });

      const spoofedSignIn = await extApp.request(
        "http://127.0.0.1:3000/api/auth/sign-in/username",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-host": "evil.example",
            "x-forwarded-proto": "https",
            origin: "https://evil.example",
          },
          body: JSON.stringify({ username: "admin", password: "AdminPassword123!" }),
        },
      );
      expect(spoofedSignIn.status).toBe(403);
    } finally {
      dbCtx.close();
    }
  });

  test("Stage 19: loopback AGENT_REMOTE_CONTROL_TOKEN enables admin CRUD, skips Origin CSRF, still rejects cross-site, blocks non-loopback Bearer, and silent bootstrap when env password given", async () => {
    const dbPath = createTempDbPath();
    const dbCtx = openDatabase(dbPath);
    const logs: string[] = [];

    try {
      const auth = createAuth({
        db: dbCtx.db,
        baseURL: "http://127.0.0.1:3000",
      });

      // Explicit adminPassword must NOT log plaintext password to stdout
      const boot = await ensureDefaultAdmin(dbCtx.db, auth, {
        adminPassword: "ExplicitAdminPassword!999",
        logger: { info: (...args: unknown[]) => logs.push(args.map(String).join(" ")) },
      });
      expect(boot.created).toBe(true);
      expect(boot.generatedPassword).toBeUndefined();
      expect(logs).toHaveLength(0);

      const validToken = "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8";
      expect(validToken.length).toBeGreaterThanOrEqual(32);

      // 1. Loopback app with valid 32+ char control token
      const loopbackApp = createWebApp({
        db: dbCtx.db,
        auth,
        probeAgents: async () => MOCK_PROBED_AGENTS,
        isLoopbackRequest: () => true,
        controlToken: validToken,
      });

      // GET /api/admin/users with valid Bearer succeeds as first non-banned admin
      const listRes = await loopbackApp.request("http://127.0.0.1:3000/api/admin/users", {
        headers: { authorization: `Bearer ${validToken}` },
      });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { users: Array<{ username: string; role: string }> };
      expect(listBody.users.some((u) => u.username === "admin" && u.role === "admin")).toBe(true);

      // POST /api/admin/users with arbitrary Origin header succeeds (Origin CSRF skipped for loopback control token)
      const createRes = await loopbackApp.request("http://127.0.0.1:3000/api/admin/users", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${validToken}`,
          origin: "http://other.local:9999",
        },
        body: JSON.stringify({
          username: "alice",
          password: "AliceSecretPassword12345",
          role: "user",
          disabledAgents: ["codex"],
        }),
      });
      expect(createRes.status).toBe(201);
      const createdBody = (await createRes.json()) as {
        user: { id: string; username: string; role: string; disabledAgents: string[] };
      };
      const aliceId = createdBody.user.id;
      expect(createdBody.user.username).toBe("alice");
      expect(createdBody.user.role).toBe("user");
      expect(createdBody.user.disabledAgents).toEqual(["codex"]);

      // Sec-Fetch-Site: cross-site is STILL rejected with 403 even with valid loopback control token
      const crossSiteRes = await loopbackApp.request("http://127.0.0.1:3000/api/admin/users", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${validToken}`,
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({
          username: "mallory",
          password: "MalloryPassword12345678",
          role: "user",
          disabledAgents: [],
        }),
      });
      expect(crossSiteRes.status).toBe(403);

      // PUT disabled-agents, PATCH ban, POST password, DELETE user all work with Bearer token
      const putAgentsRes = await loopbackApp.request(
        `http://127.0.0.1:3000/api/admin/users/${aliceId}/disabled-agents`,
        {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${validToken}`,
          },
          body: JSON.stringify({ disabledAgents: ["claude"] }),
        },
      );
      expect(putAgentsRes.status).toBe(200);

      const banRes = await loopbackApp.request(
        `http://127.0.0.1:3000/api/admin/users/${aliceId}/ban`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${validToken}`,
          },
          body: JSON.stringify({ banned: true }),
        },
      );
      expect(banRes.status).toBe(200);

      const pwRes = await loopbackApp.request(
        `http://127.0.0.1:3000/api/admin/users/${aliceId}/password`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${validToken}`,
          },
          body: JSON.stringify({ password: "RotatedAlicePassword9999" }),
        },
      );
      expect(pwRes.status).toBe(200);
      // Unban alice then verify rotated password works
      const unbanRes = await loopbackApp.request(
        `http://127.0.0.1:3000/api/admin/users/${aliceId}/ban`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${validToken}`,
          },
          body: JSON.stringify({ banned: false }),
        },
      );
      expect(unbanRes.status).toBe(200);
      const verifiedAlice = await verifyUserPassword(
        dbCtx.db,
        "alice",
        "RotatedAlicePassword9999",
      );
      expect(verifiedAlice?.id).toBe(aliceId);

      const delRes = await loopbackApp.request(
        `http://127.0.0.1:3000/api/admin/users/${aliceId}`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${validToken}` },
        },
      );
      expect(delRes.status).toBe(200);

      // Wrong Bearer token on loopback -> 401
      const wrongRes = await loopbackApp.request("http://127.0.0.1:3000/api/admin/users", {
        headers: { authorization: "Bearer wrong-token-0000000000000000000000000" },
      });
      expect(wrongRes.status).toBe(401);

      // 2. Non-loopback app carrying valid Bearer token MUST ALWAYS return 401
      const nonLoopbackApp = createWebApp({
        db: dbCtx.db,
        auth,
        probeAgents: async () => MOCK_PROBED_AGENTS,
        isLoopbackRequest: () => false,
        controlToken: validToken,
      });
      const remoteBearerRes = await nonLoopbackApp.request(
        "http://192.168.1.5:3000/api/admin/users",
        {
          headers: { authorization: `Bearer ${validToken}` },
        },
      );
      expect(remoteBearerRes.status).toBe(401);

      // 3. Control token shorter than 32 chars is rejected even on loopback
      const shortTokenApp = createWebApp({
        db: dbCtx.db,
        auth,
        probeAgents: async () => MOCK_PROBED_AGENTS,
        isLoopbackRequest: () => true,
        controlToken: "too-short-token",
      });
      const shortRes = await shortTokenApp.request("http://127.0.0.1:3000/api/admin/users", {
        headers: { authorization: "Bearer too-short-token" },
      });
      expect(shortRes.status).toBe(401);
    } finally {
      dbCtx.close();
    }
  });
});
