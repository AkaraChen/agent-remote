import { timingSafeEqual } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import type { AppAuth } from "../auth/index.ts";
import { user, type AppDatabase } from "../db/index.ts";
import type { UserRow } from "./mappers.ts";

export const MIN_CONTROL_TOKEN_LENGTH = 32;

export interface AuthVariables {
  currentUser: UserRow;
  sessionId: string;
  isControlTokenAuth?: boolean;
}

export interface RequireAuthOptions {
  controlToken?: string;
  isLoopbackRequest?: (c: Context) => boolean;
}

export function extractBearerToken(req: Request): string | null {
  const raw = req.headers.get("authorization");
  if (!raw) return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  if (!match || !match[1]) return null;
  return match[1].trim();
}

export function hasBearerAuthorizationHeader(req: Request): boolean {
  const raw = req.headers.get("authorization");
  return typeof raw === "string" && /^Bearer\b/i.test(raw.trim());
}

export function matchesControlToken(
  candidate: string | null | undefined,
  expected: string | null | undefined,
): boolean {
  if (
    typeof candidate !== "string" ||
    typeof expected !== "string" ||
    expected.length < MIN_CONTROL_TOKEN_LENGTH
  ) {
    return false;
  }
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export function createRequireAuthMiddleware(
  db: AppDatabase,
  auth: AppAuth,
  options: RequireAuthOptions = {},
): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
    if (hasBearerAuthorizationHeader(c.req.raw)) {
      const isLoopback = Boolean(options.isLoopbackRequest?.(c));
      if (!isLoopback) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const expectedToken =
        options.controlToken !== undefined
          ? options.controlToken
          : process.env.AGENT_REMOTE_CONTROL_TOKEN;
      const token = extractBearerToken(c.req.raw);
      if (!matchesControlToken(token, expectedToken)) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const adminUser = db
        .select()
        .from(user)
        .where(and(eq(user.role, "admin"), eq(user.banned, false)))
        .orderBy(asc(user.createdAt))
        .get();

      if (!adminUser) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      c.set("currentUser", adminUser);
      c.set("sessionId", "control-token");
      c.set("isControlTokenAuth", true);
      await next();
      return;
    }

    const sessionResult = await auth.api.getSession({
      headers: c.req.raw.headers,
    });

    if (!sessionResult?.user || !sessionResult.session) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const dbUser = db
      .select()
      .from(user)
      .where(eq(user.id, sessionResult.user.id))
      .get();

    if (!dbUser || dbUser.banned) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    c.set("currentUser", dbUser);
    c.set("sessionId", sessionResult.session.id);
    c.set("isControlTokenAuth", false);
    await next();
  };
}

export const requireAdminMiddleware: MiddlewareHandler<{ Variables: AuthVariables }> = async (
  c,
  next,
) => {
  const currentUser = c.get("currentUser");
  if (currentUser.role !== "admin") {
    return c.json({ error: "Forbidden: admin role required" }, 403);
  }
  await next();
};
