import { Hono } from "hono";
import { probeHostAgents, type AgentProbeFn } from "../agents/index.ts";
import {
  createLoginRateLimiter,
  type AppAuth,
  type LoginRateLimitOptions,
} from "../auth/index.ts";
import type { AppDatabase } from "../db/index.ts";
import { EMBEDDED_WEB_ASSETS, type EmbeddedWebAsset } from "./embedded-assets.gen.ts";
import { createRequireAuthMiddleware, type AuthVariables } from "./middleware.ts";
import { createAdminRoutes } from "./routes/admin.ts";
import { createMeRoutes } from "./routes/me.ts";

export interface CreateWebAppOptions {
  db: AppDatabase;
  auth: AppAuth;
  probeAgents?: AgentProbeFn;
  loginRateLimit?: LoginRateLimitOptions;
}

function serveEmbeddedAsset(asset: EmbeddedWebAsset, method: string): Response {
  const headers = new Headers({
    "Content-Type": asset.contentType,
    "Cache-Control": asset.immutable
      ? "public, max-age=31536000, immutable"
      : "no-cache",
  });
  if (method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(Bun.file(asset.filePath), { status: 200, headers });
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
    .route("/api/me", meRoutes)
    .all("/api/*", (c) => c.json({ error: "Not found" }, 404))
    .on(["GET", "HEAD"], "*", (c) => {
      const reqPath = c.req.path;
      const directAsset = EMBEDDED_WEB_ASSETS[reqPath];
      if (directAsset) {
        return serveEmbeddedAsset(directAsset, c.req.method);
      }

      // Do not SPA-fallback missing hashed asset files
      if (reqPath.startsWith("/assets/")) {
        return c.text("Not found", 404);
      }

      const indexHtml = EMBEDDED_WEB_ASSETS["/index.html"];
      if (!indexHtml) {
        return c.text("Web UI assets not built. Run `bun run web:build`.", 404);
      }
      return serveEmbeddedAsset(indexHtml, c.req.method);
    });

  return app;
}

export type AppType = ReturnType<typeof createWebApp>;
