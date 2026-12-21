import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { AppAuth } from "../auth/index.ts";
import { user, type AppDatabase } from "./index.ts";

export interface BootstrapAdminOptions {
  adminUsername?: string;
  adminPassword?: string;
  logger?: Pick<Console, "info">;
}

export interface BootstrapAdminResult {
  created: boolean;
  username: string;
  generatedPassword?: string;
}

function generateStrongPassword(): string {
  // 24-byte URL-safe base64 gives 32 high-entropy characters
  return randomBytes(24).toString("base64url");
}

/**
 * Ensures at least one admin user exists in the database.
 * Uses `auth.api.createUser` directly so public sign-up stays disabled.
 * Idempotent: if any user with role === "admin" already exists, does nothing.
 */
export async function ensureDefaultAdmin(
  db: AppDatabase,
  auth: AppAuth,
  options: BootstrapAdminOptions = {},
): Promise<BootstrapAdminResult> {
  const existingAdmin = db.select().from(user).where(eq(user.role, "admin")).get();
  if (existingAdmin) {
    return {
      created: false,
      username: existingAdmin.username ?? "admin",
    };
  }

  const adminUsername = (options.adminUsername ?? "admin").trim().toLowerCase();
  const envPassword = options.adminPassword ?? process.env.AGENT_REMOTE_ADMIN_PASSWORD;
  const isGenerated = !envPassword || envPassword.trim().length === 0;
  const password = isGenerated ? generateStrongPassword() : envPassword.trim();

  await auth.api.createUser({
    body: {
      name: "Administrator",
      email: `${adminUsername}@agent-remote.local`,
      password,
      role: "admin",
      data: {
        username: adminUsername,
        displayUsername: adminUsername,
        disabledAgents: "[]",
      },
    },
  });

  if (isGenerated) {
    const log = options.logger ?? console;
    log.info(
      `[agent-remote] Created default admin account (username="${adminUsername}", password="${password}"). Please change it after first login.`,
    );
  }

  return {
    created: true,
    username: adminUsername,
    ...(isGenerated ? { generatedPassword: password } : {}),
  };
}
