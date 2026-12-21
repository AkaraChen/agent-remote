import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { admin, username } from "better-auth/plugins";
import { schema, type AppDatabase } from "../db/index.ts";
import { getOrCreateAuthSecret } from "../db/settings.ts";
import { hashPassword, verifyPassword } from "./password.ts";

export interface CreateAuthOptions {
  db: AppDatabase;
  baseURL?: string;
  secret?: string;
  trustedOrigins?: string[];
}

export function createAuth(options: CreateAuthOptions) {
  const secret =
    options.secret ??
    process.env.AGENT_REMOTE_AUTH_SECRET ??
    process.env.BETTER_AUTH_SECRET ??
    getOrCreateAuthSecret(options.db);

  const baseURL = options.baseURL ?? process.env.AGENT_REMOTE_BASE_URL ?? "http://127.0.0.1:3000";

  return betterAuth({
    database: drizzleAdapter(options.db, {
      provider: "sqlite",
      schema,
    }),
    basePath: "/api/auth",
    baseURL,
    secret,
    trustedOrigins: options.trustedOrigins ?? ["http://localhost:*", "http://127.0.0.1:*"],
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      password: {
        hash: hashPassword,
        verify: verifyPassword,
      },
    },
    user: {
      additionalFields: {
        disabledAgents: {
          type: "string",
          defaultValue: "[]",
          required: false,
          input: false,
        },
      },
    },
    plugins: [
      username(),
      admin({
        defaultRole: "user",
        adminRoles: ["admin"],
      }),
    ],
  });
}

export type AppAuth = ReturnType<typeof createAuth>;

export { hashPassword, verifyPassword, verifyUserPassword } from "./password.ts";
export { createLoginRateLimiter, type LoginRateLimitOptions } from "./rate-limit.ts";
