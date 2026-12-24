import type { SshKeyDto, UserDto } from "../contracts/index.ts";
import type { user, userSshKeys } from "../db/schema.ts";
import { parseJsonStringArray } from "../db/settings.ts";

export type UserRow = typeof user.$inferSelect;
export type SshKeyRow = typeof userSshKeys.$inferSelect;

export function toUserDto(row: UserRow): UserDto {
  return {
    id: row.id,
    username: row.username,
    displayUsername: row.displayUsername,
    name: row.name,
    email: row.email,
    role: row.role ?? "user",
    banned: Boolean(row.banned),
    banReason: row.banReason ?? null,
    banExpires: row.banExpires ? row.banExpires.toISOString() : null,
    disabledAgents: parseJsonStringArray(row.disabledAgents),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toSshKeyDto(row: SshKeyRow): SshKeyDto {
  return {
    id: row.id,
    userId: row.userId,
    label: row.label,
    publicKey: row.publicKey,
    fingerprint: row.fingerprint,
    createdAt: row.createdAt.toISOString(),
  };
}
