import { Hono } from "hono";
import { probeHostAgents, type AgentProbeFn } from "../agents/index.ts";
import {
  createLoginRateLimiter,
  type AppAuth,
  type LoginRateLimitOptions,
} from "../auth/index.ts";
import type { AppDatabase } from "../db/index.ts";
import { createRequireAuthMiddleware, type AuthVariables } from "./middleware.ts";
import { createAdminRoutes } from "./routes/admin.ts";
import { createMeRoutes } from "./routes/me.ts";

export interface CreateWebAppOptions {
  db: AppDatabase;
  auth: AppAuth;
  probeAgents?: AgentProbeFn;
  loginRateLimit?: LoginRateLimitOptions;
}

export function createWebApp(options: CreateWebAppOptions) {
  const probeAgents = options.probeAgents ?? (() => probeHostAgents());
  const { middleware: loginRateLimitMiddleware } = createLoginRateLimiter(
    options.loginRateLimit,
  );
  const requireAuth = createRequireAuthMiddleware(options.db, options.auth);

  const adminRoutes = createAdminRoutes({
    db: options.db,
    auth: options.auth,
    probeAgents,
  });

  const meRoutes = createMeRoutes({
    db: options.db,
    auth: options.auth,
    probeAgents,
  });

  const app = new Hono<{ Variables: AuthVariables }>()
    .get("/api/health", (c) => c.json({ ok: true }))
    .use("/api/auth/*", loginRateLimitMiddleware)
    .on(["POST", "GET"], "/api/auth/*", (c) => options.auth.handler(c.req.raw))
    .use("/api/admin/*", requireAuth)
    .use("/api/me/*", requireAuth)
    .route("/api/admin", adminRoutes)
    .route("/api/me", meRoutes);

  return app;
}

export type AppType = ReturnType<typeof createWebApp>;
