import { hc } from "hono/client";
import type { AppType } from "../../src/web/app.ts";

export type ApiClient = ReturnType<typeof hc<AppType>>;

export class ApiError extends Error {
  readonly status: number;
  readonly retryAfterSeconds?: number;

  constructor(message: string, status: number, retryAfterSeconds?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export function createApiClient(options?: { baseUrl?: string; fetchImpl?: FetchLike }): {
  rpc: ApiClient;
  rawFetch: FetchLike;
  baseUrl: string;
} {
  const baseUrl = options?.baseUrl ?? (typeof window !== "undefined" ? window.location.origin : "");
  const baseFetch: FetchLike =
    options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  const rawFetch: FetchLike = (input, init) => {
    return baseFetch(input, {
      credentials: "include",
      ...init,
    });
  };

  const rpc = hc<AppType>(baseUrl, {
    fetch: rawFetch as typeof fetch,
  });

  return { rpc, rawFetch, baseUrl };
}

let activeClient = createApiClient();

export function getApiClient(): ApiClient {
  return activeClient.rpc;
}

export function configureApiClient(options?: { baseUrl?: string; fetchImpl?: FetchLike }): void {
  activeClient = createApiClient(options);
}

export async function extractErrorMessage(res: {
  status: number;
  headers: Headers;
  json: () => Promise<unknown>;
}): Promise<ApiError> {
  const retryHeader = res.headers.get("Retry-After");
  let retryAfterSeconds = retryHeader ? Number.parseInt(retryHeader, 10) : undefined;
  if (retryAfterSeconds !== undefined && !Number.isFinite(retryAfterSeconds)) {
    retryAfterSeconds = undefined;
  }

  try {
    const data = (await res.json()) as {
      error?: string | { message?: string };
      message?: string;
      retryAfterSeconds?: number;
    };
    if (typeof data.retryAfterSeconds === "number" && Number.isFinite(data.retryAfterSeconds)) {
      retryAfterSeconds = data.retryAfterSeconds;
    }
    const msg =
      (typeof data.error === "string" ? data.error : data.error?.message) ??
      data.message ??
      `Request failed (${res.status})`;
    return new ApiError(msg, res.status, retryAfterSeconds);
  } catch {
    return new ApiError(`Request failed (${res.status})`, res.status, retryAfterSeconds);
  }
}

export async function signInWithUsername(params: {
  username: string;
  password: string;
}): Promise<void> {
  const url = `${activeClient.baseUrl}/api/auth/sign-in/username`;
  const res = await activeClient.rawFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  if (!res.ok) {
    throw await extractErrorMessage(res);
  }
}

export async function signOut(): Promise<void> {
  const url = `${activeClient.baseUrl}/api/auth/sign-out`;
  const res = await activeClient.rawFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  if (!res.ok && res.status !== 401) {
    throw await extractErrorMessage(res);
  }
}

export const queryKeys = {
  me: ["me"] as const,
  mySshKeys: ["me", "ssh-keys"] as const,
  mySnippets: ["me", "acpc-snippets"] as const,
  adminUsers: ["admin", "users"] as const,
  adminUserSshKeys: (userId: string) => ["admin", "users", userId, "ssh-keys"] as const,
  adminAgents: ["admin", "agents"] as const,
  adminSettings: ["admin", "settings"] as const,
};
