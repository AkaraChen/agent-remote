import { randomBytes } from "node:crypto";
import type {
  CreateSharedMemberInput,
  DshCredentialsService,
  SharedMemberInfo,
  UpdateSharedMemberInput,
} from "../shared/types.ts";
import {
  resolveCredentialSecret,
  unsetCredentialSecret,
} from "./remote-servers.ts";

const USERNAME_RE = /^[a-zA-Z0-9_-]{2,32}$/;

export function getSharedMemberSecretCredentialKey(userId: string): string {
  const upper = userId
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  return `AGENT_REMOTE_MEMBER_SECRET_${upper || "MEMBER"}`;
}

export function validateSharedMemberUsername(raw: string): string {
  const trimmed = raw.trim();
  if (!USERNAME_RE.test(trimmed)) {
    throw new Error(
      "Username must be 2-32 characters using letters, numbers, underscores, or hyphens.",
    );
  }
  if (trimmed.toLowerCase() === "admin") {
    throw new Error(
      'Username "admin" is reserved and cannot be used for shared members.',
    );
  }
  return trimmed;
}

export function generateShareSecret(): string {
  // 18 bytes -> exact 24 base64url characters (144 bits of entropy)
  return randomBytes(18).toString("base64url");
}

interface AdminUserDto {
  id: string;
  username: string | null;
  name?: string;
  role: string;
  banned: boolean;
  disabledAgents: string[];
}

export interface LocalMembersManagerOptions {
  getWebPort: () => number | null;
  getControlToken: () => string | null;
  getAdminPassword?: () => Promise<string | null>;
  credentials?: DshCredentialsService;
  fetchImpl?: typeof fetch;
}

function extractCookieHeader(response: Response): string {
  const getSetCookie = (
    response.headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie;
  const rawList =
    typeof getSetCookie === "function"
      ? getSetCookie.call(response.headers)
      : response.headers.get("set-cookie")
        ? [response.headers.get("set-cookie")!]
        : [];
  return rawList
    .map((raw) => raw.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair))
    .join("; ");
}

export class LocalMembersManager {
  private readonly getWebPort: () => number | null;
  private readonly getControlToken: () => string | null;
  private readonly getAdminPassword?: () => Promise<string | null>;
  private readonly credentials?: DshCredentialsService;
  private readonly fetchImpl: typeof fetch;

  private cachedMembers: SharedMemberInfo[] = [];
  private fallbackCookie: string | null = null;
  private fallbackCookiePort: number | null = null;

  constructor(options: LocalMembersManagerOptions) {
    this.getWebPort = options.getWebPort;
    this.getControlToken = options.getControlToken;
    this.getAdminPassword = options.getAdminPassword;
    this.credentials = options.credentials;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  getCachedMembers(): SharedMemberInfo[] {
    return this.cachedMembers.map((m) => ({
      ...m,
      disabledAgents: [...m.disabledAgents],
    }));
  }

  clearCache(): void {
    this.cachedMembers = [];
    this.fallbackCookie = null;
    this.fallbackCookiePort = null;
  }

  private getBaseUrl(): { baseUrl: string; webPort: number } {
    const webPort = this.getWebPort();
    if (!webPort) {
      throw new Error("Local server is not running.");
    }
    return {
      baseUrl: `http://127.0.0.1:${webPort}`,
      webPort,
    };
  }

  private async signInLegacyCookie(
    baseUrl: string,
    webPort: number,
  ): Promise<string | null> {
    if (this.fallbackCookie && this.fallbackCookiePort === webPort) {
      return this.fallbackCookie;
    }
    const password = await this.getAdminPassword?.();
    if (!password) return null;

    const res = await this.fetchImpl(`${baseUrl}/api/auth/sign-in/username`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseUrl,
      },
      body: JSON.stringify({ username: "admin", password }),
    });
    if (!res.ok) return null;
    const cookie = extractCookieHeader(res);
    if (!cookie) return null;
    this.fallbackCookie = cookie;
    this.fallbackCookiePort = webPort;
    return cookie;
  }

  private async requestAdminJson<T>(
    endpointPath: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    const { baseUrl, webPort } = this.getBaseUrl();
    const url = `${baseUrl}${endpointPath}`;
    const bodyText =
      init.body !== undefined ? JSON.stringify(init.body) : undefined;
    const method = init.method ?? "GET";

    const doFetch = async (headers: Record<string, string>) =>
      await this.fetchImpl(url, {
        method,
        headers: {
          ...(bodyText !== undefined
            ? { "content-type": "application/json" }
            : {}),
          ...headers,
        },
        ...(bodyText !== undefined ? { body: bodyText } : {}),
      });

    let res: Response;
    const controlToken = this.getControlToken();
    if (controlToken) {
      res = await doFetch({ authorization: `Bearer ${controlToken}` });
      if (res.status === 401 && this.getAdminPassword) {
        // Fallback for older v0.1.0 agent-remote binary that doesn't support control token
        const cookie = await this.signInLegacyCookie(baseUrl, webPort);
        if (cookie) {
          res = await doFetch({ cookie, origin: baseUrl });
        }
      }
    } else {
      const cookie = await this.signInLegacyCookie(baseUrl, webPort);
      if (!cookie) {
        throw new Error("Local server control authentication is unavailable.");
      }
      res = await doFetch({ cookie, origin: baseUrl });
    }

    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = (await res.json()) as Record<string, unknown>;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const message =
        typeof parsed?.error === "string" && parsed.error.trim()
          ? parsed.error
          : `Local admin API failed (HTTP ${res.status})`;
      throw new Error(message);
    }

    return (parsed ?? {}) as T;
  }

  async listMembers(): Promise<SharedMemberInfo[]> {
    const webPort = this.getWebPort();
    if (!webPort) {
      this.cachedMembers = [];
      return [];
    }

    const res = await this.requestAdminJson<{ users?: AdminUserDto[] }>(
      "/api/admin/users",
    );
    const nonAdminUsers = (res.users ?? []).filter((u) => u.role !== "admin");
    const members: SharedMemberInfo[] = [];

    for (const u of nonAdminUsers) {
      const isDevice = !u.username && u.id.startsWith("dsh-");
      const displayUsername =
        (u.username && u.username.trim()) ||
        (u.name && u.name.trim()) ||
        u.id.slice(0, 16);
      const credKey = getSharedMemberSecretCredentialKey(u.id);
      const secret = isDevice
        ? undefined
        : await resolveCredentialSecret(this.credentials, credKey);
      members.push({
        id: u.id,
        username: displayUsername,
        ...(isDevice ? { isDevice: true } : {}),
        banned: Boolean(u.banned),
        disabledAgents: Array.isArray(u.disabledAgents)
          ? [...u.disabledAgents]
          : [],
        shareSecret: isDevice ? null : (secret ?? null),
      });
    }

    this.cachedMembers = members;
    return this.getCachedMembers();
  }

  async createMember(
    input: CreateSharedMemberInput,
  ): Promise<SharedMemberInfo[]> {
    const username = validateSharedMemberUsername(input.username);
    const secret = generateShareSecret();
    const disabledAgents = Array.isArray(input.disabledAgents)
      ? [...new Set(input.disabledAgents)]
      : [];

    const created = await this.requestAdminJson<{ user?: AdminUserDto }>(
      "/api/admin/users",
      {
        method: "POST",
        body: {
          username,
          password: secret,
          role: "user",
          disabledAgents,
        },
      },
    );

    const userId = created.user?.id;
    if (userId && this.credentials) {
      const credKey = getSharedMemberSecretCredentialKey(userId);
      await this.credentials.set(credKey, secret);
    }

    return await this.listMembers();
  }

  async updateMember(
    input: UpdateSharedMemberInput,
  ): Promise<SharedMemberInfo[]> {
    const userId = input.userId.trim();
    if (!userId) {
      throw new Error("userId is required");
    }

    if (input.disabledAgents !== undefined) {
      await this.requestAdminJson(
        `/api/admin/users/${encodeURIComponent(userId)}/disabled-agents`,
        {
          method: "PUT",
          body: {
            disabledAgents: [...new Set(input.disabledAgents)],
          },
        },
      );
    }

    if (input.enabled !== undefined) {
      await this.requestAdminJson(
        `/api/admin/users/${encodeURIComponent(userId)}/ban`,
        {
          method: "PATCH",
          body: {
            banned: !input.enabled,
          },
        },
      );
    }

    if (input.rotateSecret) {
      const newSecret = generateShareSecret();
      await this.requestAdminJson(
        `/api/admin/users/${encodeURIComponent(userId)}/password`,
        {
          method: "POST",
          body: {
            password: newSecret,
          },
        },
      );
      if (this.credentials) {
        const credKey = getSharedMemberSecretCredentialKey(userId);
        await this.credentials.set(credKey, newSecret);
      }
    }

    return await this.listMembers();
  }

  async deleteMember(userIdRaw: string): Promise<SharedMemberInfo[]> {
    const userId = userIdRaw.trim();
    if (!userId) {
      throw new Error("userId is required");
    }

    await this.requestAdminJson(
      `/api/admin/users/${encodeURIComponent(userId)}`,
      {
        method: "DELETE",
      },
    );

    const credKey = getSharedMemberSecretCredentialKey(userId);
    await unsetCredentialSecret(this.credentials, credKey);

    return await this.listMembers();
  }
}
