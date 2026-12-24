import type { Context, MiddlewareHandler } from "hono";
import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";

export interface LoginRateLimitOptions {
  /** Max login attempts allowed per `${ip}:${identifier}` within `durationSeconds`. Default: 10. */
  points?: number;
  /** Max aggregate login attempts allowed per `${ip}` within `durationSeconds`. Default: max(points * 5, 30). */
  ipPoints?: number;
  /** Window duration in seconds. Default: 60. */
  durationSeconds?: number;
  /** Block duration in seconds after exceeding points. Default: 60. */
  blockDurationSeconds?: number;
  /** Upper bound on tracked keys per limiter to prevent unbounded Map growth. Default: 10_000. */
  maxTrackedKeys?: number;
  /**
   * Trust `X-Forwarded-For` / `X-Real-IP` proxy headers.
   * Disabled by default so clients cannot spoof headers to bypass rate limits.
   */
  trustProxy?: boolean;
  /** Optional custom connection IP resolver (e.g. from Bun server.requestIP). */
  resolveClientIp?: (c: Context) => string | undefined;
}

function getClientIp(c: Context, options: LoginRateLimitOptions): string {
  if (options.trustProxy) {
    const forwarded = c.req.raw.headers.get("x-forwarded-for");
    if (forwarded) {
      const first = forwarded.split(",")[0]?.trim();
      if (first) return first;
    }
    const realIp = c.req.raw.headers.get("x-real-ip")?.trim();
    if (realIp) return realIp;
  }

  const resolved = options.resolveClientIp?.(c)?.trim();
  if (resolved) return resolved;

  return "direct";
}

async function extractLoginIdentifier(req: Request): Promise<string> {
  try {
    const body = (await req.clone().json()) as Record<string, unknown> | null;
    if (body && typeof body === "object") {
      if (typeof body.username === "string" && body.username.trim().length > 0) {
        return body.username.trim().toLowerCase();
      }
      if (typeof body.email === "string" && body.email.trim().length > 0) {
        return body.email.trim().toLowerCase();
      }
    }
  } catch {
    // Non-JSON or empty body: fall back to anonymous bucket
  }
  return "_unknown";
}

function trackKeyWithBound(
  tracked: Map<string, number>,
  limiter: RateLimiterMemory,
  key: string,
  maxTrackedKeys: number,
  ttlMs: number,
): void {
  const now = Date.now();
  if (!tracked.has(key) && tracked.size >= maxTrackedKeys) {
    // First prune expired entries
    for (const [existingKey, expiresAt] of tracked) {
      if (expiresAt <= now) {
        tracked.delete(existingKey);
        void limiter.delete(existingKey).catch(() => {});
      }
      if (tracked.size < maxTrackedKeys) {
        break;
      }
    }
    // If still at capacity, evict oldest entries (FIFO / LRU order)
    while (tracked.size >= maxTrackedKeys) {
      const oldestKey = tracked.keys().next().value;
      if (oldestKey === undefined) break;
      tracked.delete(oldestKey);
      void limiter.delete(oldestKey).catch(() => {});
    }
  }
  tracked.delete(key);
  tracked.set(key, now + ttlMs);
}

export function createLoginRateLimiter(options: LoginRateLimitOptions = {}): {
  limiter: RateLimiterMemory;
  ipLimiter: RateLimiterMemory;
  middleware: MiddlewareHandler;
} {
  const points = options.points ?? 10;
  const ipPoints = options.ipPoints ?? Math.max(points * 5, 30);
  const durationSeconds = options.durationSeconds ?? 60;
  const blockDurationSeconds = options.blockDurationSeconds ?? 60;
  const maxTrackedKeys = Math.max(1, options.maxTrackedKeys ?? 10_000);
  const ttlMs = Math.max(durationSeconds, blockDurationSeconds) * 1000;

  const limiter = new RateLimiterMemory({
    points,
    duration: durationSeconds,
    blockDuration: blockDurationSeconds,
  });

  const ipLimiter = new RateLimiterMemory({
    points: ipPoints,
    duration: durationSeconds,
    blockDuration: blockDurationSeconds,
  });

  const trackedAccountKeys = new Map<string, number>();
  const trackedIpKeys = new Map<string, number>();

  const middleware: MiddlewareHandler = async (c, next) => {
    if (c.req.method === "POST" && c.req.path.startsWith("/api/auth/sign-in")) {
      const ip = getClientIp(c, options);
      const identifier = await extractLoginIdentifier(c.req.raw);
      const accountKey = `${ip}:${identifier}`;

      trackKeyWithBound(trackedIpKeys, ipLimiter, ip, maxTrackedKeys, ttlMs);
      trackKeyWithBound(trackedAccountKeys, limiter, accountKey, maxTrackedKeys, ttlMs);

      try {
        await ipLimiter.consume(ip, 1);
        await limiter.consume(accountKey, 1);
      } catch (err) {
        if (err instanceof RateLimiterRes) {
          const retryAfterSeconds = Math.max(1, Math.ceil(err.msBeforeNext / 1000));
          c.header("Retry-After", String(retryAfterSeconds));
          return c.json(
            {
              error: "Too many login attempts. Please try again later.",
              retryAfterSeconds,
            },
            429,
          );
        }
        throw err;
      }

      await next();

      if (c.res.status >= 200 && c.res.status < 300) {
        trackedAccountKeys.delete(accountKey);
        await limiter.delete(accountKey).catch(() => {});
      }
      return;
    }
    await next();
  };

  return { limiter, ipLimiter, middleware };
}
