import { randomUUID } from "node:crypto";
import { zValidator } from "@hono/zod-validator";
import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { buildAdminAgentList, type AgentProbeFn } from "../../agents/index.ts";
import { hashPassword } from "../../auth/index.ts";
import {
  CreateSshKeyInputSchema,
  CreateUserInputSchema,
  parseOpenSshPublicKey,
  ResetPasswordInputSchema,
  SetDisabledAgentsInputSchema,
  SetUserBanInputSchema,
  UpdateServerSettingsInputSchema,
} from "../../contracts/index.ts";
import { account, session, user, userSshKeys, type AppDatabase } from "../../db/index.ts";
import {
  getServerSettingsRaw,
  toServerSettingsDto,
  updateServerSettings,
} from "../../db/settings.ts";
import { toSshKeyDto, toUserDto } from "../mappers.ts";
import { requireAdminMiddleware, type AuthVariables } from "../middleware.ts";

export interface AdminRoutesDeps {
  db: AppDatabase;
  probeAgents: AgentProbeFn;
}

export function createAdminRoutes(deps: AdminRoutesDeps) {
  const { db, probeAgents } = deps;

  return new Hono<{ Variables: AuthVariables }>()
    .use("*", requireAdminMiddleware)
    .get("/users", (c) => {
      const rows = db.select().from(user).orderBy(asc(user.createdAt)).all();
      return c.json({ users: rows.map(toUserDto) });
    })
    .post("/users", zValidator("json", CreateUserInputSchema), async (c) => {
      const input = c.req.valid("json");
      const normalizedUsername = input.username.toLowerCase();
      const email = (input.email ?? `${normalizedUsername}@agent-remote.local`).toLowerCase();

      const existingByUsername = db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.username, normalizedUsername))
        .get();
      if (existingByUsername) {
        return c.json({ error: "Username already exists" }, 409);
      }

      const existingByEmail = db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.email, email))
        .get();
      if (existingByEmail) {
        return c.json({ error: "Email already exists" }, 409);
      }

      const now = new Date();
      const userId = randomUUID();
      const passwordHash = await hashPassword(input.password);

      db.insert(user)
        .values({
          id: userId,
          name: input.name ?? input.username,
          email,
          emailVerified: false,
          username: normalizedUsername,
          displayUsername: input.username,
          role: input.role,
          banned: false,
          disabledAgents: JSON.stringify([...new Set(input.disabledAgents)]),
          createdAt: now,
          updatedAt: now,
        })
        .run();

      db.insert(account)
        .values({
          id: randomUUID(),
          accountId: userId,
          providerId: "credential",
          userId,
          password: passwordHash,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      const created = db.select().from(user).where(eq(user.id, userId)).get();
      if (!created) {
        return c.json({ error: "Failed to create user" }, 500);
      }
      return c.json({ user: toUserDto(created) }, 201);
    })
    .post(
      "/users/:userId/password",
      zValidator("json", ResetPasswordInputSchema),
      async (c) => {
        const userId = c.req.param("userId");
        const { password } = c.req.valid("json");

        const target = db.select().from(user).where(eq(user.id, userId)).get();
        if (!target) {
          return c.json({ error: "User not found" }, 404);
        }

        const now = new Date();
        const passwordHash = await hashPassword(password);
        const existingAccount = db
          .select()
          .from(account)
          .where(and(eq(account.userId, userId), eq(account.providerId, "credential")))
          .get();

        if (existingAccount) {
          db.update(account)
            .set({ password: passwordHash, updatedAt: now })
            .where(eq(account.id, existingAccount.id))
            .run();
        } else {
          db.insert(account)
            .values({
              id: randomUUID(),
              accountId: userId,
              providerId: "credential",
              userId,
              password: passwordHash,
              createdAt: now,
              updatedAt: now,
            })
            .run();
        }

        db.update(user).set({ updatedAt: now }).where(eq(user.id, userId)).run();
        return c.json({ ok: true });
      },
    )
    .patch("/users/:userId/ban", zValidator("json", SetUserBanInputSchema), (c) => {
      const userId = c.req.param("userId");
      const currentUser = c.get("currentUser");
      const { banned, banReason } = c.req.valid("json");

      if (userId === currentUser.id && banned) {
        return c.json({ error: "Cannot ban your own admin account" }, 400);
      }

      const target = db.select().from(user).where(eq(user.id, userId)).get();
      if (!target) {
        return c.json({ error: "User not found" }, 404);
      }

      const now = new Date();
      db.update(user)
        .set({
          banned,
          banReason: banned ? (banReason ?? null) : null,
          banExpires: null,
          updatedAt: now,
        })
        .where(eq(user.id, userId))
        .run();

      if (banned) {
        db.delete(session).where(eq(session.userId, userId)).run();
      }

      const updated = db.select().from(user).where(eq(user.id, userId)).get();
      if (!updated) {
        return c.json({ error: "User not found" }, 404);
      }
      return c.json({ user: toUserDto(updated) });
    })
    .delete("/users/:userId", (c) => {
      const userId = c.req.param("userId");
      const currentUser = c.get("currentUser");

      if (userId === currentUser.id) {
        return c.json({ error: "Cannot delete your own admin account" }, 400);
      }

      const target = db.select({ id: user.id }).from(user).where(eq(user.id, userId)).get();
      if (!target) {
        return c.json({ error: "User not found" }, 404);
      }

      db.delete(user).where(eq(user.id, userId)).run();
      return c.json({ ok: true });
    })
    .put(
      "/users/:userId/disabled-agents",
      zValidator("json", SetDisabledAgentsInputSchema),
      (c) => {
        const userId = c.req.param("userId");
        const { disabledAgents } = c.req.valid("json");

        const target = db.select().from(user).where(eq(user.id, userId)).get();
        if (!target) {
          return c.json({ error: "User not found" }, 404);
        }

        const uniqueDisabled = [...new Set(disabledAgents)];
        db.update(user)
          .set({
            disabledAgents: JSON.stringify(uniqueDisabled),
            updatedAt: new Date(),
          })
          .where(eq(user.id, userId))
          .run();

        const updated = db.select().from(user).where(eq(user.id, userId)).get();
        if (!updated) {
          return c.json({ error: "User not found" }, 404);
        }
        return c.json({ user: toUserDto(updated) });
      },
    )
    .get("/users/:userId/ssh-keys", (c) => {
      const userId = c.req.param("userId");
      const target = db.select({ id: user.id }).from(user).where(eq(user.id, userId)).get();
      if (!target) {
        return c.json({ error: "User not found" }, 404);
      }
      const rows = db
        .select()
        .from(userSshKeys)
        .where(eq(userSshKeys.userId, userId))
        .orderBy(asc(userSshKeys.createdAt))
        .all();
      return c.json({ sshKeys: rows.map(toSshKeyDto) });
    })
    .post(
      "/users/:userId/ssh-keys",
      zValidator("json", CreateSshKeyInputSchema),
      (c) => {
        const userId = c.req.param("userId");
        const { label, publicKey } = c.req.valid("json");

        const target = db.select({ id: user.id }).from(user).where(eq(user.id, userId)).get();
        if (!target) {
          return c.json({ error: "User not found" }, 404);
        }

        const parsed = parseOpenSshPublicKey(publicKey);
        if (!parsed) {
          return c.json({ error: "Invalid OpenSSH public key format" }, 400);
        }

        const duplicate = db
          .select({ id: userSshKeys.id })
          .from(userSshKeys)
          .where(
            and(
              eq(userSshKeys.userId, userId),
              eq(userSshKeys.fingerprint, parsed.fingerprint),
            ),
          )
          .get();
        if (duplicate) {
          return c.json({ error: "SSH public key already registered for this user" }, 409);
        }

        const keyId = randomUUID();
        const now = new Date();
        db.insert(userSshKeys)
          .values({
            id: keyId,
            userId,
            label,
            publicKey: parsed.normalized,
            fingerprint: parsed.fingerprint,
            createdAt: now,
          })
          .run();

        const created = db.select().from(userSshKeys).where(eq(userSshKeys.id, keyId)).get();
        if (!created) {
          return c.json({ error: "Failed to save SSH key" }, 500);
        }
        return c.json({ sshKey: toSshKeyDto(created) }, 201);
      },
    )
    .delete("/users/:userId/ssh-keys/:keyId", (c) => {
      const userId = c.req.param("userId");
      const keyId = c.req.param("keyId");

      const existing = db
        .select({ id: userSshKeys.id })
        .from(userSshKeys)
        .where(and(eq(userSshKeys.id, keyId), eq(userSshKeys.userId, userId)))
        .get();
      if (!existing) {
        return c.json({ error: "SSH key not found" }, 404);
      }

      db.delete(userSshKeys).where(eq(userSshKeys.id, keyId)).run();
      return c.json({ ok: true });
    })
    .get("/agents", async (c) => {
      const [probed, settings] = await Promise.all([
        probeAgents(),
        Promise.resolve(getServerSettingsRaw(db)),
      ]);
      return c.json({
        agents: buildAdminAgentList(probed, settings),
        globalDisabledAgents: settings.globalDisabledAgents,
      });
    })
    .get("/settings", (c) => {
      const settings = getServerSettingsRaw(db);
      return c.json({ settings: toServerSettingsDto(settings) });
    })
    .patch("/settings", zValidator("json", UpdateServerSettingsInputSchema), (c) => {
      const patch = c.req.valid("json");
      const updated = updateServerSettings(db, patch);
      return c.json({ settings: toServerSettingsDto(updated) });
    });
}
