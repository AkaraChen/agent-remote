import { z } from "zod";
import { parseOpenSshPublicKey } from "./ssh-key.ts";

export { parseOpenSshPublicKey, type ParsedSshPublicKey } from "./ssh-key.ts";

export const AgentPlacementSchema = z.enum(["outside", "inside"]);
export type AgentPlacement = z.infer<typeof AgentPlacementSchema>;

export const UserRoleSchema = z.enum(["user", "admin"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const UsernameSchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[a-zA-Z0-9._-]+$/, "Username may only contain letters, numbers, '.', '_', '-'");

export const PasswordSchema = z.string().min(8).max(128);

export const OpenSshPublicKeySchema = z
  .string()
  .trim()
  .refine((val) => parseOpenSshPublicKey(val) !== null, {
    message: "Invalid OpenSSH public key format",
  });

export const CreateUserInputSchema = z.object({
  username: UsernameSchema,
  password: PasswordSchema,
  name: z.string().trim().min(1).max(120).optional(),
  email: z.email().optional(),
  role: UserRoleSchema.default("user"),
  disabledAgents: z.array(z.string().min(1)).default([]),
});
export type CreateUserInput = z.infer<typeof CreateUserInputSchema>;

export const ResetPasswordInputSchema = z.object({
  password: PasswordSchema,
});
export type ResetPasswordInput = z.infer<typeof ResetPasswordInputSchema>;

export const ChangeOwnPasswordInputSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: PasswordSchema,
});
export type ChangeOwnPasswordInput = z.infer<typeof ChangeOwnPasswordInputSchema>;

export const SetUserBanInputSchema = z.object({
  banned: z.boolean(),
  banReason: z.string().trim().max(500).nullable().optional(),
});
export type SetUserBanInput = z.infer<typeof SetUserBanInputSchema>;

export const SetDisabledAgentsInputSchema = z.object({
  disabledAgents: z.array(z.string().min(1)),
});
export type SetDisabledAgentsInput = z.infer<typeof SetDisabledAgentsInputSchema>;

export const CreateSshKeyInputSchema = z.object({
  label: z.string().trim().min(1).max(100),
  publicKey: OpenSshPublicKeySchema,
});
export type CreateSshKeyInput = z.infer<typeof CreateSshKeyInputSchema>;

export const UpdateServerSettingsInputSchema = z.object({
  publicSshHost: z.string().trim().min(1).max(255).optional(),
  globalDisabledAgents: z.array(z.string().min(1)).optional(),
});
export type UpdateServerSettingsInput = z.infer<typeof UpdateServerSettingsInputSchema>;

export interface UserDto {
  id: string;
  username: string | null;
  displayUsername: string | null;
  name: string;
  email: string;
  role: string;
  banned: boolean;
  banReason: string | null;
  banExpires: string | null;
  disabledAgents: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SshKeyDto {
  id: string;
  userId: string;
  label: string;
  publicKey: string;
  fingerprint: string;
  createdAt: string;
}

export interface ProbedAgentDto {
  id: string;
  name: string;
  installed: boolean;
  installationKind: "available" | "unsupported" | "not_found";
  via: "executable" | "bundled" | null;
  command: string | null;
  version: string | null;
  reason: string | null;
  globallyDisabled: boolean;
  hasStaticApiKey: boolean;
  agentPlacement: AgentPlacement[];
}

export interface EffectiveAgentDto {
  id: string;
  name: string;
  via: "executable" | "bundled" | null;
  version: string | null;
  agentPlacement: AgentPlacement[];
}

export interface ServerSettingsDto {
  publicSshHost: string;
  globalDisabledAgents: string[];
  updatedAt: string;
}

export interface AcpcAgentSnippetDto {
  agentId: string;
  name: string;
  slug: string;
  agentPlacement: AgentPlacement[];
  addCommand: string;
  runCommand: string;
}

export interface AcpcConnectSnippetsDto {
  publicSshHost: string;
  username: string;
  install: {
    unix: string;
    windows: string;
  };
  agents: AcpcAgentSnippetDto[];
}
