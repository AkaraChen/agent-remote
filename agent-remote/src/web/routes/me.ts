import { randomUUID } from "node:crypto";
import { zValidator } from "@hono/zod-validator";
import { APIError } from "better-auth/api";
import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  buildAcpcConnectSnippets,
  computeEffectiveAgents,
  type AgentProbeFn,
} from "../../agents/index.ts";
import type { AppAuth } from "../../auth/index.ts";
import type { HostApiKeyResolverFn } from "../../credentials/index.ts";
import {
  ChangeOwnPasswordInputSchema,
  CreateSshKeyInputSchema,
  parseOpenSshPublicKey,
} from "../../contracts/index.ts";
import { userSshKeys, type AppDatabase } from "../../db/index.ts";
import { getServerSettingsRaw, parseJsonStringArray } from "../../db/settings.ts";
import { toSshKeyDto, toUserDto } from "../mappers.ts";
import type { AuthVariables } from "../middleware.ts";

export interface MeRoutesDeps {
  db: AppDatabase;
  auth: AppAuth;
  probeAgents: AgentProbeFn;
  resolveHostApiKey?: HostApiKeyResolverFn;
}

export function createMeRoutes(deps: MeRoutesDeps) {
  const { db, auth, probeAgents, resolveHostApiKey } = deps;

  return new Hono<{ Variables: AuthVariables }>()
    .get("/", async (c) => {
      const currentUser = c.get("currentUser");
      const settings = getServerSettingsRaw(db);
      const probed = await probeAgents();
      const userDisabled = parseJsonStringArray(currentUser.disabledAgents);
      const effectiveAgents = computeEffectiveAgents(
        probed,
        settings,
        userDisabled,
        resolveHostApiKey,
      );

      return c.json({
        user: toUserDto(currentUser),
        effectiveAgents,
      });
    })
    .post("/password", zValidator("json", ChangeOwnPasswordInputSchema), async (c) => {
      const { currentPassword, newPassword } = c.req.valid("json");

      try {
        await auth.api.changePassword({
          headers: c.req.raw.headers,
          body: {
            currentPassword,
            newPassword,
          },
        });
        return c.json({ ok: true });
      } catch (err) {
        if (err instanceof APIError) {
          const status = (
            err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 400
          ) as ContentfulStatusCode;
          return c.json({ error: err.message }, status);
        }
        return c.json(
          { error: err instanceof Error ? err.message : "Failed to change password" },
          500,
        );
      }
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
      const effectiveAgents = computeEffectiveAgents(
        probed,
        settings,
        userDisabled,
        resolveHostApiKey,
      );

      const snippets = buildAcpcConnectSnippets({
        publicSshHost: settings.publicSshHost,
        username: currentUser.username ?? currentUser.name,
        effectiveAgents,
      });

      return c.json({ snippets });
    });
}
