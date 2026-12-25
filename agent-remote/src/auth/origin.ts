export interface RequestOriginPolicyOptions {
  /** Static list of trusted origins (e.g. from AGENT_REMOTE_BASE_URL / AGENT_REMOTE_TRUSTED_ORIGINS). */
  trustedOrigins?: readonly string[];
  /** Trust X-Forwarded-Host / X-Forwarded-Proto from non-loopback reverse proxies. Default: false. */
  trustProxy?: boolean;
  /** Returns true when the underlying TCP peer is loopback (127.0.0.1 / ::1 / ::ffff:127.0.0.1). */
  isLoopbackRequest?: (req: Request) => boolean;
}

export function isLoopbackIp(ip: string | undefined | null): boolean {
  if (!ip) return false;
  const normalized = ip.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "::ffff:127.0.0.1"
  );
}

export function parseTrustedOriginsEnv(raw: string | undefined): string[] {
  if (!raw) return [];
  const origins: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origins.push(parsed.origin);
      }
    } catch {
      // Ignore malformed origin entries
    }
  }
  return Array.from(new Set(origins));
}

function parseForwardedOrigin(req: Request): string | null {
  const rawHost = req.headers.get("x-forwarded-host");
  if (!rawHost) return null;
  const firstHost = rawHost.split(",")[0]?.trim() ?? "";
  if (!firstHost || /[/@\\\s]/.test(firstHost)) {
    return null;
  }

  const rawProto = req.headers.get("x-forwarded-proto");
  const firstProto = rawProto ? (rawProto.split(",")[0]?.trim().toLowerCase() ?? "") : "";
  const proto = firstProto || "https";
  if (proto !== "https" && proto !== "http") {
    return null;
  }

  try {
    const parsed = new URL(`${proto}://${firstHost}`);
    if (
      parsed.origin === "null" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Computes all exact origins allowed for `req` under the shared reverse-proxy /
 * tunnel origin policy used by both Hono's `sameOriginCsrfGuard` and
 * `better-auth`'s dynamic `trustedOrigins(request)`.
 */
export function resolveAllowedRequestOrigins(
  req: Request,
  options: RequestOriginPolicyOptions = {},
): string[] {
  const allowed = new Set<string>();

  for (const candidate of options.trustedOrigins ?? []) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        allowed.add(parsed.origin);
      }
    } catch {
      // Skip non-URL / wildcard entries for exact-origin matching
    }
  }

  try {
    const reqUrl = new URL(req.url);
    if (reqUrl.protocol === "http:" || reqUrl.protocol === "https:") {
      allowed.add(reqUrl.origin);
      // Zero-config TLS-terminating tunnel/proxy preserving Host (e.g. cloudflared, Caddy, Nginx)
      if (reqUrl.protocol === "http:") {
        allowed.add(new URL(`https://${reqUrl.host}`).origin);
      }
    }
  } catch {
    // Ignore malformed request URL
  }

  const canTrustForwarded =
    options.trustProxy === true || options.isLoopbackRequest?.(req) === true;
  if (canTrustForwarded) {
    const forwardedOrigin = parseForwardedOrigin(req);
    if (forwardedOrigin) {
      allowed.add(forwardedOrigin);
    }
  }

  return Array.from(allowed);
}

/**
 * Validates an `Origin` header value against the shared request-origin policy.
 * Rejects `"null"` and malformed origins immediately.
 */
export function isOriginAllowedForRequest(
  req: Request,
  originHeader: string,
  options: RequestOriginPolicyOptions = {},
): boolean {
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") {
    return false;
  }

  let originUrl: URL;
  try {
    originUrl = new URL(trimmed);
  } catch {
    return false;
  }

  if (
    originUrl.origin === "null" ||
    (originUrl.protocol !== "http:" && originUrl.protocol !== "https:")
  ) {
    return false;
  }

  const allowed = resolveAllowedRequestOrigins(req, options);
  return allowed.includes(originUrl.origin);
}
