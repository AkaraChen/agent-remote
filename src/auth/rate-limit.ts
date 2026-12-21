import type { MiddlewareHandler } from "hono";
import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";

export interface LoginRateLimitOptions {
  /** Max login attempts allowed per key within `durationSeconds`. Default: 10. */
  points?: number;
  /** Window duration in seconds. Default: 60. */
  durationSeconds?: number;
  /** Block duration in seconds after exceeding `points`. Default: 60. */
  blockDurationSeconds?: number;
}

function getClientKey(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "local";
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
      const key = getClientKey(c.req.raw.headers);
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
