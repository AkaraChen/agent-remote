import { eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import type { AppAuth } from "../auth/index.ts";
import { user, type AppDatabase } from "../db/index.ts";
import type { UserRow } from "./mappers.ts";

export interface AuthVariables {
  currentUser: UserRow;
  sessionId: string;
}

export function createRequireAuthMiddleware(
  db: AppDatabase,
  auth: AppAuth,
): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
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
