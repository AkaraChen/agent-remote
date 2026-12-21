import { randomUUID } from "node:crypto";
import { zValidator } from "@hono/zod-validator";
import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  buildAcpcConnectSnippets,
  computeEffectiveAgents,
  type AgentProbeFn,
} from "../../agents/index.ts";
import { hashPassword, verifyPassword } from "../../auth/index.ts";
import {
  ChangeOwnPasswordInputSchema,
  CreateSshKeyInputSchema,
  parseOpenSshPublicKey,
} from "../../contracts/index.ts";
import { account, user, userSshKeys, type AppDatabase } from "../../db/index.ts";
import { getServerSettingsRaw, parseJsonStringArray } from "../../db/settings.ts";
import { toSshKeyDto, toUserDto } from "../mappers.ts";
import type { AuthVariables } from "../middleware.ts";

export interface MeRoutesDeps {
  db: AppDatabase;
  probeAgents: AgentProbeFn;
}

export function createMeRoutes(deps: MeRoutesDeps) {
  const { db, probeAgents } = deps;

  return new Hono<{ Variables: AuthVariables }>()
    .get("/", async (c) => {
      const currentUser = c.get("currentUser");
      const settings = getServerSettingsRaw(db);
      const probed = await probeAgents();
      const userDisabled = parseJsonStringArray(currentUser.disabledAgents);
      const effectiveAgents = computeEffectiveAgents(probed, settings, userDisabled);

      return c.json({
        user: toUserDto(currentUser),
        effectiveAgents,
      });
    })
    .post("/password", zValidator("json", ChangeOwnPasswordInputSchema), async (c) => {
      const currentUser = c.get("currentUser");
      const { currentPassword, newPassword } = c.req.valid("json");

      const credAccount = db
        .select()
        .from(account)
        .where(
          and(eq(account.userId, currentUser.id), eq(account.providerId, "credential")),
        )
        .get();

      if (!credAccount?.password) {
        return c.json({ error: "Password authentication is not configured for this account" }, 400);
      }

      const valid = await verifyPassword({
        hash: credAccount.password,
        password: currentPassword,
      });
      if (!valid) {
        return c.json({ error: "Current password is incorrect" }, 400);
      }

      const now = new Date();
      const nextHash = await hashPassword(newPassword);
      db.update(account)
        .set({ password: nextHash, updatedAt: now })
        .where(eq(account.id, credAccount.id))
        .run();
      db.update(user).set({ updatedAt: now }).where(eq(user.id, currentUser.id)).run();

      return c.json({ ok: true });
    })
    .get("/ssh-keys", (c) => {
      const currentUser = c.get("currentUser");
      const rows = db
        .select()
        .from(userSshKeys)
        .where(eq(userSshKeys.userId, currentUser.id))
        .orderBy(asc(userSshKeys.createdAt))
        .all();
      return c.json({ sshKeys: rows.map(toSshKeyDto) });
    })
    .post("/ssh-keys", zValidator("json", CreateSshKeyInputSchema), (c) => {
      const currentUser = c.get("currentUser");
      const { label, publicKey } = c.req.valid("json");

      const parsed = parseOpenSshPublicKey(publicKey);
      if (!parsed) {
        return c.json({ error: "Invalid OpenSSH public key format" }, 400);
      }

      const duplicate = db
        .select({ id: userSshKeys.id })
        .from(userSshKeys)
        .where(
          and(
            eq(userSshKeys.userId, currentUser.id),
            eq(userSshKeys.fingerprint, parsed.fingerprint),
          ),
        )
        .get();
      if (duplicate) {
        return c.json({ error: "SSH public key already exists" }, 409);
      }

      const keyId = randomUUID();
      const now = new Date();
      db.insert(userSshKeys)
        .values({
          id: keyId,
          userId: currentUser.id,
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
    })
    .delete("/ssh-keys/:keyId", (c) => {
      const currentUser = c.get("currentUser");
      const keyId = c.req.param("keyId");

      const existing = db
        .select({ id: userSshKeys.id })
        .from(userSshKeys)
        .where(and(eq(userSshKeys.id, keyId), eq(userSshKeys.userId, currentUser.id)))
        .get();
      if (!existing) {
        return c.json({ error: "SSH key not found" }, 404);
      }

      db.delete(userSshKeys).where(eq(userSshKeys.id, keyId)).run();
      return c.json({ ok: true });
    })
    .get("/acpc-snippets", async (c) => {
      const currentUser = c.get("currentUser");
      const settings = getServerSettingsRaw(db);
      const probed = await probeAgents();
      const userDisabled = parseJsonStringArray(currentUser.disabledAgents);
      const effectiveAgents = computeEffectiveAgents(probed, settings, userDisabled);

      const snippets = buildAcpcConnectSnippets({
        publicSshHost: settings.publicSshHost,
        username: currentUser.username ?? currentUser.name,
        effectiveAgents,
      });

      return c.json({ snippets });
    });
}
