import * as crypto from "node:crypto";
import { Hono } from "hono";
import { proxy } from "hono/proxy";
import {
  assertSafeUpstreamUrl,
  ForbiddenUpstreamError,
  type DnsLookupFn,
} from "../network/ip-guard.ts";

export const SESSION_PROXY_TOKEN_PREFIX = "ar_sess_";

export interface SessionProxyEntry {
  readonly token: string;
  readonly agentId: string;
  readonly provider: string;
  readonly upstreamBaseUrl: string;
  readonly apiKey: string;
  readonly createdAt: number;
}

export interface IssueSessionProxyTokenInput {
  agentId: string;
  provider: string;
  upstreamBaseUrl: string;
  apiKey: string;
}

export interface SessionProxyTokenStore {
  issue(input: IssueSessionProxyTokenInput): SessionProxyEntry;
  get(token: string): SessionProxyEntry | undefined;
  revoke(token: string): boolean;
  clear(): void;
  readonly size: number;
}

export function createSessionProxyTokenStore(): SessionProxyTokenStore {
  const entries = new Map<string, SessionProxyEntry>();

  return {
    issue(input: IssueSessionProxyTokenInput): SessionProxyEntry {
      // Validate upstream URL syntax eagerly so malformed bases fail at registration time.
      const parsed = new URL(input.upstreamBaseUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(
          `Unsupported upstreamBaseUrl protocol "${parsed.protocol}". Expected http: or https:.`,
        );
      }
      if (!input.apiKey || input.apiKey.trim().length === 0) {
        throw new Error("apiKey must not be empty when issuing a session proxy token.");
      }

      const token = `${SESSION_PROXY_TOKEN_PREFIX}${crypto.randomBytes(24).toString("hex")}`;
      const entry: SessionProxyEntry = {
        token,
        agentId: input.agentId,
        provider: input.provider,
        upstreamBaseUrl: parsed.toString(),
        apiKey: input.apiKey,
        createdAt: Date.now(),
      };
      entries.set(token, entry);
      return entry;
    },
    get(token: string): SessionProxyEntry | undefined {
      return entries.get(token);
    },
    revoke(token: string): boolean {
      return entries.delete(token);
    },
    clear(): void {
      entries.clear();
    },
    get size(): number {
      return entries.size;
    },
  };
}

const defaultTokenStore = createSessionProxyTokenStore();

export function issueSessionProxyToken(input: IssueSessionProxyTokenInput): SessionProxyEntry {
  return defaultTokenStore.issue(input);
}

export function getSessionProxyToken(token: string): SessionProxyEntry | undefined {
  return defaultTokenStore.get(token);
}

export function revokeSessionProxyToken(token: string): boolean {
  return defaultTokenStore.revoke(token);
}

function extractHeaderToken(headers: Headers): string | null {
  const apiKeyHeader = headers.get("x-api-key")?.trim();
  if (apiKeyHeader && apiKeyHeader.startsWith(SESSION_PROXY_TOKEN_PREFIX)) {
    return apiKeyHeader;
  }

  const googApiKeyHeader = headers.get("x-goog-api-key")?.trim();
  if (googApiKeyHeader && googApiKeyHeader.startsWith(SESSION_PROXY_TOKEN_PREFIX)) {
    return googApiKeyHeader;
  }

  const authHeader = headers.get("authorization")?.trim();
  if (authHeader) {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader);
    if (match?.[1] && match[1].startsWith(SESSION_PROXY_TOKEN_PREFIX)) {
      return match[1];
    }
  }

  return null;
}

function buildLockedUpstreamUrl(
  upstreamBaseUrl: string,
  relativePath: string,
  search: string,
): URL {
  const base = new URL(upstreamBaseUrl);
  const cleanedRelative = relativePath.replace(/^\/+/, "");

  // Reject path traversal segments in relative path.
  if (cleanedRelative.length > 0) {
    const segments = cleanedRelative.split("/");
    for (const seg of segments) {
      if (seg === "..") {
        throw new ForbiddenUpstreamError("Path traversal is not allowed in proxy requests.");
      }
    }
  }

  const basePath = base.pathname.replace(/\/+$/, "");
  const combinedPath = cleanedRelative ? `${basePath}/${cleanedRelative}` : basePath || "/";

  const target = new URL(base.toString());
  target.pathname = combinedPath;
  target.search = search;

  if (target.origin !== base.origin) {
    throw new ForbiddenUpstreamError("Proxy target origin mismatch.");
  }

  return target;
}

function isAnthropicProvider(provider: string): boolean {
  return provider.trim().toLowerCase() === "anthropic";
}

function isGoogleProvider(provider: string): boolean {
  const normalized = provider.trim().toLowerCase();
  return normalized === "google" || normalized === "gemini";
}

export interface CreateStaticApiKeyProxyOptions {
  store?: SessionProxyTokenStore;
  /**
   * Explicitly allow forwarding to loopback/internal upstreams in automated tests.
   * Defaults to `false` (strict SSRF protection).
   */
  allowInternalUpstreamForTests?: boolean;
  /** Optional DNS lookup override for tests. */
  lookup?: DnsLookupFn;
}

/**
 * Creates a standalone Hono sub-app serving `/api/proxy/:token/*` (and header-based
 * `x-api-key` / `Authorization: Bearer ar_sess_*` fallback on `/api/proxy/*`).
 *
 * Strips the sandbox pseudo-token, enforces anti-SSRF upstream IP checks, injects
 * the real provider static API key, and streams responses (including SSE) via `hono/proxy`.
 */
export function createStaticApiKeyProxyApp(options: CreateStaticApiKeyProxyOptions = {}) {
  const store = options.store ?? defaultTokenStore;
  const allowInternalForTests = options.allowInternalUpstreamForTests ?? false;

  const app = new Hono();

  app.all("/api/proxy/*", async (c) => {
    const reqUrl = new URL(c.req.url);
    const afterPrefix = reqUrl.pathname.slice("/api/proxy/".length);
    const slashIdx = afterPrefix.indexOf("/");
    const firstSegment = slashIdx === -1 ? afterPrefix : afterPrefix.slice(0, slashIdx);
    const restAfterFirst = slashIdx === -1 ? "" : afterPrefix.slice(slashIdx + 1);

    const headerToken = extractHeaderToken(c.req.raw.headers);

    let token: string | null = null;
    let relativePath: string;

    if (firstSegment.startsWith(SESSION_PROXY_TOKEN_PREFIX)) {
      token = firstSegment;
      relativePath = restAfterFirst;
      if (headerToken && headerToken !== token) {
        return c.json({ error: "Mismatched session proxy token" }, 401);
      }
    } else if (headerToken) {
      token = headerToken;
      relativePath = afterPrefix;
    } else {
      return c.json({ error: "Missing session proxy token" }, 401);
    }

    const entry = store.get(token);
    if (!entry) {
      return c.json({ error: "Invalid or revoked session proxy token" }, 401);
    }

    let targetUrl: URL;
    try {
      targetUrl = buildLockedUpstreamUrl(entry.upstreamBaseUrl, relativePath, reqUrl.search);
      await assertSafeUpstreamUrl(targetUrl, {
        allowInternalForTests,
        lookup: options.lookup,
      });
    } catch (err) {
      if (err instanceof ForbiddenUpstreamError) {
        return c.json({ error: err.message }, 403);
      }
      return c.json(
        { error: err instanceof Error ? err.message : "Invalid upstream target" },
        400,
      );
    }

    const forwardHeaders = new Headers(c.req.raw.headers);
    forwardHeaders.delete("host");
    forwardHeaders.delete("authorization");
    forwardHeaders.delete("x-api-key");
    forwardHeaders.delete("x-goog-api-key");
    forwardHeaders.delete("x-forwarded-host");
    forwardHeaders.delete("x-forwarded-for");

    if (isAnthropicProvider(entry.provider)) {
      forwardHeaders.set("x-api-key", entry.apiKey);
    } else if (isGoogleProvider(entry.provider)) {
      forwardHeaders.set("x-goog-api-key", entry.apiKey);
    } else {
      forwardHeaders.set("authorization", `Bearer ${entry.apiKey}`);
    }

    // Never follow upstream 3xx redirects automatically: following redirects in
    // host fetch() would bypass assertSafeUpstreamUrl and enable SSRF to LAN/IMDS.
    return proxy(targetUrl.toString(), {
      raw: c.req.raw,
      headers: forwardHeaders,
      redirect: "manual",
    });
  });

  app.all("/api/proxy", (c) => c.json({ error: "Missing session proxy token" }, 401));

  return app;
}

export interface BuildSandboxProxyEnvInput {
  agentId: string;
  provider: string;
  proxyBaseUrl: string;
  sessionToken: string;
}

/**
 * Builds minimal proxy environment variables for sandboxed agent processes.
 * Only ever injects the short-lived `ar_sess_*` pseudo-token — never the real API key.
 */
export function buildSandboxProxyEnv(input: BuildSandboxProxyEnvInput): Record<string, string> {
  const base = input.proxyBaseUrl.replace(/\/+$/, "");
  const tokenBaseUrl = `${base}/api/proxy/${input.sessionToken}`;
  const agent = input.agentId.trim().toLowerCase();
  const provider = input.provider.trim().toLowerCase();

  if (agent === "claude" || agent === "amp") {
    return {
      ANTHROPIC_BASE_URL: tokenBaseUrl,
      ANTHROPIC_API_KEY: input.sessionToken,
    };
  }

  if (agent === "codex") {
    return {
      OPENAI_BASE_URL: tokenBaseUrl,
      OPENAI_API_KEY: input.sessionToken,
    };
  }

  if (agent === "gemini") {
    return {
      GEMINI_API_KEY: input.sessionToken,
      GOOGLE_GEMINI_BASE_URL: tokenBaseUrl,
    };
  }

  if (agent === "opencode") {
    if (provider === "anthropic") {
      return {
        ANTHROPIC_BASE_URL: tokenBaseUrl,
        ANTHROPIC_API_KEY: input.sessionToken,
      };
    }
    if (isGoogleProvider(provider)) {
      return {
        GEMINI_API_KEY: input.sessionToken,
        GOOGLE_GEMINI_BASE_URL: tokenBaseUrl,
      };
    }
    return {
      OPENAI_BASE_URL: tokenBaseUrl,
      OPENAI_API_KEY: input.sessionToken,
    };
  }

  if (agent === "kimi") {
    return {
      MOONSHOT_BASE_URL: tokenBaseUrl,
      MOONSHOT_API_KEY: input.sessionToken,
      KIMI_BASE_URL: tokenBaseUrl,
      KIMI_API_KEY: input.sessionToken,
      OPENAI_BASE_URL: tokenBaseUrl,
      OPENAI_API_KEY: input.sessionToken,
    };
  }

  if (agent === "grok") {
    return {
      XAI_BASE_URL: tokenBaseUrl,
      XAI_API_KEY: input.sessionToken,
      OPENAI_BASE_URL: tokenBaseUrl,
      OPENAI_API_KEY: input.sessionToken,
    };
  }

  if (agent === "dsh") {
    return {
      DEEPSEEK_BASE_URL: tokenBaseUrl,
      DEEPSEEK_API_KEY: input.sessionToken,
      OPENAI_BASE_URL: tokenBaseUrl,
      OPENAI_API_KEY: input.sessionToken,
    };
  }

  if (agent === "qwen") {
    return {
      DASHSCOPE_BASE_URL: tokenBaseUrl,
      DASHSCOPE_API_KEY: input.sessionToken,
      OPENAI_BASE_URL: tokenBaseUrl,
      OPENAI_API_KEY: input.sessionToken,
    };
  }

  if (provider === "anthropic") {
    return {
      ANTHROPIC_BASE_URL: tokenBaseUrl,
      ANTHROPIC_API_KEY: input.sessionToken,
    };
  }

  if (isGoogleProvider(provider)) {
    return {
      GEMINI_API_KEY: input.sessionToken,
      GOOGLE_GEMINI_BASE_URL: tokenBaseUrl,
    };
  }

  return {
    OPENAI_BASE_URL: tokenBaseUrl,
    OPENAI_API_KEY: input.sessionToken,
  };
}
