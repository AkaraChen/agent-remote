import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { utils as sshUtils } from "ssh2";
import type {
  ServerSettingsDto,
  UpdateServerSettingsInput,
} from "../contracts/index.ts";
import { serverSettings, type AppDatabase } from "./index.ts";

export interface ParsedServerSettings {
  publicSshHost: string;
  globalDisabledAgents: string[];
  updatedAt: Date;
}

export function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [
      ...new Set(
        parsed.filter((item): item is string => typeof item === "string" && item.length > 0),
      ),
    ];
  } catch {
    return [];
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

/**
 * Returns the persisted Ed25519 SSH host private key (OpenSSH format), generating
 * and storing one on first startup so the server's SSH host fingerprint remains
 * stable across restarts. Never exposed in `/api/admin/settings`.
 */
export function getOrCreateSshHostPrivateKeyPem(db: AppDatabase): string {
  const row = db
    .select({ sshHostPrivateKeyPem: serverSettings.sshHostPrivateKeyPem })
    .from(serverSettings)
    .where(eq(serverSettings.id, 1))
    .get();
  if (row?.sshHostPrivateKeyPem && row.sshHostPrivateKeyPem.trim().length > 0) {
    return row.sshHostPrivateKeyPem;
  }

  const generated = sshUtils.generateKeyPairSync("ed25519");
  const privatePem = generated.private;
  const now = new Date();
  if (!row) {
    db.insert(serverSettings)
      .values({
        id: 1,
        globalDisabledAgents: "[]",
        publicSshHost: process.env.AGENT_REMOTE_PUBLIC_SSH_HOST || "localhost:2222",
        authSecret: randomBytes(32).toString("hex"),
        sshHostPrivateKeyPem: privatePem,
        updatedAt: now,
      })
      .run();
  } else {
    db.update(serverSettings)
      .set({ sshHostPrivateKeyPem: privatePem, updatedAt: now })
      .where(eq(serverSettings.id, 1))
      .run();
  }
  return privatePem;
}

/**
 * Computes the standard OpenSSH `SHA256:<base64-no-pad>` host key fingerprint
 * from an SSH private or public key buffer/PEM.
 */
export function computeSshKeyFingerprintFromBlob(keyBlob: Buffer): string {
  const digest = createHash("sha256").update(keyBlob).digest("base64").replace(/=+$/, "");
  return `SHA256:${digest}`;
}

export function getSshHostKeyFingerprint(privateKeyPem: string): string {
  const parsed = sshUtils.parseKey(privateKeyPem);
  if (parsed instanceof Error) {
    throw new Error(`Invalid SSH host key: ${parsed.message}`);
  }
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!key) {
    throw new Error("Failed to parse SSH host key");
  }
  return computeSshKeyFingerprintFromBlob(key.getPublicSSH());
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
        updatedAt: now,
      })
      .run();
    return {
      publicSshHost: "localhost:2222",
      globalDisabledAgents: [],
      updatedAt: now,
    };
  }

  return {
    publicSshHost: row.publicSshHost,
    globalDisabledAgents: parseJsonStringArray(row.globalDisabledAgents),
    updatedAt: row.updatedAt,
  };
}

export function toServerSettingsDto(settings: ParsedServerSettings): ServerSettingsDto {
  return {
    publicSshHost: settings.publicSshHost,
    globalDisabledAgents: settings.globalDisabledAgents,
    updatedAt: settings.updatedAt.toISOString(),
  };
}

export function updateServerSettings(
  db: AppDatabase,
  patch: UpdateServerSettingsInput,
): ParsedServerSettings {
  const current = getServerSettingsRaw(db);
  const now = new Date();

  const nextPublicSshHost = patch.publicSshHost ?? current.publicSshHost;
  const nextGlobalDisabled =
    patch.globalDisabledAgents !== undefined
      ? [...new Set(patch.globalDisabledAgents)]
      : current.globalDisabledAgents;

  db.update(serverSettings)
    .set({
      publicSshHost: nextPublicSshHost,
      globalDisabledAgents: JSON.stringify(nextGlobalDisabled),
      updatedAt: now,
    })
    .where(eq(serverSettings.id, 1))
    .run();

  return {
    publicSshHost: nextPublicSshHost,
    globalDisabledAgents: nextGlobalDisabled,
    updatedAt: now,
  };
}
