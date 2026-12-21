import type { Context, MiddlewareHandler } from "hono";
import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";

export interface LoginRateLimitOptions {
  /** Max login attempts allowed per key within `durationSeconds`. Default: 10. */
  points?: number;
  /** Window duration in seconds. Default: 60. */
  durationSeconds?: number;
  /** Block duration in seconds after exceeding `points`. Default: 60. */
  blockDurationSeconds?: number;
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

export function createLoginRateLimiter(options: LoginRateLimitOptions = {}): {
  limiter: RateLimiterMemory;
  middleware: MiddlewareHandler;
} {
  const limiter = new RateLimiterMemory({
    points: options.points ?? 10,
    duration: options.durationSeconds ?? 60,
    blockDuration: options.blockDurationSeconds ?? 60,
  });

  const middleware: MiddlewareHandler = async (c, next) => {
    if (c.req.method === "POST" && c.req.path.startsWith("/api/auth/sign-in")) {
      const ip = getClientIp(c, options);
      const identifier = await extractLoginIdentifier(c.req.raw);
      const key = `${ip}:${identifier}`;
      try {
        await limiter.consume(key, 1);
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
    }
    await next();
  };

  return { limiter, middleware };
}
