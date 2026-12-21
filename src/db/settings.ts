import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  maskApiKey,
  type AgentApiConfigDto,
  type AgentApiConfigInput,
  type ServerSettingsDto,
  type StoredAgentApiConfig,
  type UpdateServerSettingsInput,
} from "../contracts/index.ts";
import { serverSettings, type AppDatabase } from "./index.ts";

export interface ParsedServerSettings {
  publicSshHost: string;
  globalDisabledAgents: string[];
  agentApiConfigs: Record<string, StoredAgentApiConfig>;
  updatedAt: Date;
}

export function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((item): item is string => typeof item === "string" && item.length > 0))];
  } catch {
    return [];
  }
}

function parseAgentApiConfigs(raw: string | null | undefined): Record<string, StoredAgentApiConfig> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, StoredAgentApiConfig> = {};
    for (const [agentId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const obj = value as Record<string, unknown>;
      result[agentId] = {
        provider: typeof obj.provider === "string" ? obj.provider : null,
        baseUrl: typeof obj.baseUrl === "string" ? obj.baseUrl : null,
        apiKey: typeof obj.apiKey === "string" && obj.apiKey.length > 0 ? obj.apiKey : null,
        updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : new Date().toISOString(),
      };
    }
    return result;
  } catch {
    return {};
  }
}

export function getOrCreateAuthSecret(db: AppDatabase): string {
  const row = db
    .select({ authSecret: serverSettings.authSecret })
    .from(serverSettings)
    .where(eq(serverSettings.id, 1))
    .get();
  if (row?.authSecret) {
    return row.authSecret;
  }

  const generated = randomBytes(32).toString("hex");
  const now = new Date();
  if (!row) {
    db.insert(serverSettings)
      .values({
        id: 1,
        globalDisabledAgents: "[]",
        publicSshHost: process.env.AGENT_REMOTE_PUBLIC_SSH_HOST || "localhost:2222",
        agentApiConfigs: "{}",
        authSecret: generated,
        updatedAt: now,
      })
      .run();
  } else {
    db.update(serverSettings)
      .set({ authSecret: generated, updatedAt: now })
      .where(eq(serverSettings.id, 1))
      .run();
  }
  return generated;
}

export function getServerSettingsRaw(db: AppDatabase): ParsedServerSettings {
  const row = db.select().from(serverSettings).where(eq(serverSettings.id, 1)).get();
  if (!row) {
    const now = new Date();
    db.insert(serverSettings)
      .values({
        id: 1,
        globalDisabledAgents: "[]",
        publicSshHost: "localhost:2222",
        agentApiConfigs: "{}",
        updatedAt: now,
      })
      .run();
    return {
      publicSshHost: "localhost:2222",
      globalDisabledAgents: [],
      agentApiConfigs: {},
      updatedAt: now,
    };
  }

  return {
    publicSshHost: row.publicSshHost,
    globalDisabledAgents: parseJsonStringArray(row.globalDisabledAgents),
    agentApiConfigs: parseAgentApiConfigs(row.agentApiConfigs),
    updatedAt: row.updatedAt,
  };
}

export function toServerSettingsDto(settings: ParsedServerSettings): ServerSettingsDto {
  const maskedConfigs: Record<string, AgentApiConfigDto> = {};
  for (const [agentId, cfg] of Object.entries(settings.agentApiConfigs)) {
    const { hasApiKey, apiKeyLast4 } = maskApiKey(cfg.apiKey);
    maskedConfigs[agentId] = {
      agentId,
      provider: cfg.provider,
      baseUrl: cfg.baseUrl,
      hasApiKey,
      apiKeyLast4,
      updatedAt: cfg.updatedAt,
    };
  }
  return {
    publicSshHost: settings.publicSshHost,
    globalDisabledAgents: settings.globalDisabledAgents,
    agentApiConfigs: maskedConfigs,
    updatedAt: settings.updatedAt.toISOString(),
  };
}

export function hasStaticApiKeyForAgent(
  settings: ParsedServerSettings,
  agentId: string,
): boolean {
  const cfg = settings.agentApiConfigs[agentId];
  return Boolean(cfg?.apiKey && cfg.apiKey.trim().length > 0);
}

function mergeAgentConfig(
  current: StoredAgentApiConfig | undefined,
  patch: AgentApiConfigInput,
  nowIso: string,
): StoredAgentApiConfig {
  return {
    provider: patch.provider === undefined ? (current?.provider ?? null) : patch.provider,
    baseUrl: patch.baseUrl === undefined ? (current?.baseUrl ?? null) : patch.baseUrl,
    apiKey: patch.apiKey === undefined ? (current?.apiKey ?? null) : patch.apiKey,
    updatedAt: nowIso,
  };
}

export function updateServerSettings(
  db: AppDatabase,
  patch: UpdateServerSettingsInput,
): ParsedServerSettings {
  const current = getServerSettingsRaw(db);
  const now = new Date();
  const nowIso = now.toISOString();

  const nextPublicSshHost = patch.publicSshHost ?? current.publicSshHost;
  const nextGlobalDisabled =
    patch.globalDisabledAgents !== undefined
      ? [...new Set(patch.globalDisabledAgents)]
      : current.globalDisabledAgents;

  const nextAgentConfigs: Record<string, StoredAgentApiConfig> = { ...current.agentApiConfigs };
  if (patch.agentApiConfigs) {
    for (const [agentId, cfgPatch] of Object.entries(patch.agentApiConfigs)) {
      nextAgentConfigs[agentId] = mergeAgentConfig(nextAgentConfigs[agentId], cfgPatch, nowIso);
    }
  }

  db.update(serverSettings)
    .set({
      publicSshHost: nextPublicSshHost,
      globalDisabledAgents: JSON.stringify(nextGlobalDisabled),
      agentApiConfigs: JSON.stringify(nextAgentConfigs),
      updatedAt: now,
    })
    .where(eq(serverSettings.id, 1))
    .run();

  return {
    publicSshHost: nextPublicSshHost,
    globalDisabledAgents: nextGlobalDisabled,
    agentApiConfigs: nextAgentConfigs,
    updatedAt: now,
  };
}
