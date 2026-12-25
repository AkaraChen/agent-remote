import * as fs from "node:fs";
import * as path from "node:path";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { probeHostAgents, type AgentProbeFn } from "../agents/index.ts";
import {
  createLoginRateLimiter,
  isLoopbackIp,
  isOriginAllowedForRequest,
  type AppAuth,
  type LoginRateLimitOptions,
} from "../auth/index.ts";
import type { HostApiKeyResolverFn } from "../credentials/index.ts";
import type { AppDatabase } from "../db/index.ts";
import { EMBEDDED_WEB_ASSETS, type EmbeddedWebAsset } from "./embedded-assets.gen.ts";
import {
  createRequireAuthMiddleware,
  extractBearerToken,
  matchesControlToken,
  type AuthVariables,
} from "./middleware.ts";
import { createAdminRoutes } from "./routes/admin.ts";
import { createMeRoutes } from "./routes/me.ts";

export interface CreateWebAppOptions {
  db: AppDatabase;
  auth: AppAuth;
  probeAgents?: AgentProbeFn;
  resolveHostApiKey?: HostApiKeyResolverFn;
  loginRateLimit?: LoginRateLimitOptions;
  trustedOrigins?: readonly string[];
  trustProxy?: boolean;
  isLoopbackRequest?: (req: Request) => boolean;
  controlToken?: string;
}

const DISK_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
};

const WEB_DIST_DIR = path.resolve(import.meta.dirname, "..", "..", "web", "dist");

function serveAssetFile(asset: EmbeddedWebAsset, method: string): Response {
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

function resolveDiskWebAsset(reqPath: string): EmbeddedWebAsset | null {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(reqPath);
  } catch {
    return null;
  }

  // Strip leading slashes and resolve strictly within WEB_DIST_DIR
  const relPath = decodedPath.replace(/^\/+/, "");
  if (!relPath) return null;

  const candidate = path.resolve(WEB_DIST_DIR, relPath);
  const boundaryPrefix = WEB_DIST_DIR.endsWith(path.sep)
    ? WEB_DIST_DIR
    : `${WEB_DIST_DIR}${path.sep}`;
  if (!candidate.startsWith(boundaryPrefix)) {
    return null;
  }

  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  const ext = path.extname(candidate).toLowerCase();
  return {
    filePath: candidate,
    contentType: DISK_CONTENT_TYPES[ext] ?? "application/octet-stream",
    immutable: decodedPath.startsWith("/assets/"),
  };
}

export function createWebApp(options: CreateWebAppOptions) {
  const probeAgents = options.probeAgents ?? (() => probeHostAgents());
  const { middleware: loginRateLimitMiddleware } = createLoginRateLimiter(
    options.loginRateLimit,
  );

  const resolveIsLoopback = (c: Context): boolean => {
    if (options.isLoopbackRequest) {
      return options.isLoopbackRequest(c.req.raw);
    }
    if (options.loginRateLimit?.resolveClientIp) {
      return isLoopbackIp(options.loginRateLimit.resolveClientIp(c));
    }
    return false;
  };

  const requireAuth = createRequireAuthMiddleware(options.db, options.auth, {
    controlToken: options.controlToken,
    isLoopbackRequest: resolveIsLoopback,
  });

  const adminRoutes = createAdminRoutes({
    db: options.db,
    auth: options.auth,
    probeAgents,
    resolveHostApiKey: options.resolveHostApiKey,
  });

  const meRoutes = createMeRoutes({
    db: options.db,
    auth: options.auth,
    probeAgents,
    resolveHostApiKey: options.resolveHostApiKey,
  });

  const hasEmbeddedAssets = Object.keys(EMBEDDED_WEB_ASSETS).length > 0;
  const trustProxy = options.trustProxy ?? options.loginRateLimit?.trustProxy ?? false;

  const sameOriginCsrfGuard: MiddlewareHandler = async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
      await next();
      return;
    }

    const secFetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
    if (secFetchSite === "cross-site") {
      return c.json({ error: "Cross-site request forbidden" }, 403);
    }

    const expectedControlToken =
      options.controlToken !== undefined
        ? options.controlToken
        : process.env.AGENT_REMOTE_CONTROL_TOKEN;
    const bearerToken = extractBearerToken(c.req.raw);
    const isValidLoopbackControlToken =
      bearerToken !== null &&
      resolveIsLoopback(c) &&
      matchesControlToken(bearerToken, expectedControlToken);

    const originHeader = c.req.header("origin");
    if (!isValidLoopbackControlToken && originHeader !== undefined) {
      const allowed = isOriginAllowedForRequest(c.req.raw, originHeader, {
        trustedOrigins: options.trustedOrigins,
        trustProxy,
        isLoopbackRequest:
          options.isLoopbackRequest ??
          (options.loginRateLimit?.resolveClientIp
            ? () => isLoopbackIp(options.loginRateLimit?.resolveClientIp?.(c))
            : undefined),
      });
      if (!allowed) {
        return c.json({ error: "Cross-origin request forbidden" }, 403);
      }
    }

    await next();
  };

  const app = new Hono<{ Variables: AuthVariables }>()
    .use(
      "*",
      secureHeaders({
        xFrameOptions: "DENY",
        xContentTypeOptions: "nosniff",
        referrerPolicy: "no-referrer",
      }),
    )
    .use("/api/*", sameOriginCsrfGuard)
    .get("/api/health", (c) => c.json({ ok: true }))
    .use("/api/auth/*", loginRateLimitMiddleware)
    .on(["POST", "GET"], "/api/auth/*", (c) => options.auth.handler(c.req.raw))
    .use("/api/admin/*", requireAuth)
    .use("/api/me/*", requireAuth)
    .route("/api/admin", adminRoutes)
    .route("/api/me", meRoutes)
    .all("/api", (c) => c.json({ error: "Not found" }, 404))
    .all("/api/*", (c) => c.json({ error: "Not found" }, 404))
    .on(["GET", "HEAD"], "*", (c) => {
      const reqPath = c.req.path;

      if (hasEmbeddedAssets) {
        const directAsset = EMBEDDED_WEB_ASSETS[reqPath];
        if (directAsset) {
          return serveAssetFile(directAsset, c.req.method);
        }

        if (reqPath.startsWith("/assets/") || path.posix.extname(reqPath) !== "") {
          return c.text("Not found", 404);
        }

        const indexHtml = EMBEDDED_WEB_ASSETS["/index.html"];
        if (!indexHtml) {
          return c.text("Web UI assets not built. Run `bun run web:build`.", 404);
        }
        return serveAssetFile(indexHtml, c.req.method);
      }

      // Source / dev fallback when EMBEDDED_WEB_ASSETS is empty and web/dist/index.html exists on disk
      const diskIndex = path.join(WEB_DIST_DIR, "index.html");
      if (!fs.existsSync(diskIndex)) {
        return c.text("Web UI assets not built. Run `bun run web:build`.", 404);
      }

      const directDiskAsset = resolveDiskWebAsset(reqPath);
      if (directDiskAsset) {
        return serveAssetFile(directDiskAsset, c.req.method);
      }

      if (reqPath.startsWith("/assets/") || path.posix.extname(reqPath) !== "") {
        return c.text("Not found", 404);
      }

      return serveAssetFile(
        {
          filePath: diskIndex,
          contentType: "text/html; charset=utf-8",
          immutable: false,
        },
        c.req.method,
      );
    });

  return app;
}

export type AppType = ReturnType<typeof createWebApp>;
