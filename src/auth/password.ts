import { and, eq } from "drizzle-orm";
import { account, user, type AppDatabase } from "../db/index.ts";

/**
 * Hashes a plaintext password with Argon2id using Bun's native password API.
 * Bound directly to better-auth so Stage 3 ssh2 password auth shares the exact
 * same password hash column with zero duplicated credential storage.
 */
export async function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: "argon2id" });
}

/**
 * Verifies a plaintext password against a stored Argon2id hash.
 * Signature matches better-auth's `emailAndPassword.password.verify`.
 */
export async function verifyPassword(params: {
  hash: string;
  password: string;
}): Promise<boolean> {
  if (!params.hash || !params.password) {
    return false;
  }
  try {
    return await Bun.password.verify(params.password, params.hash);
  } catch {
    return false;
  }
}

export interface VerifiedCredentialUser {
  id: string;
  username: string;
  name: string;
  role: string;
  disabledAgents: string;
}

let dummyArgon2HashPromise: Promise<string> | null = null;

function getDummyArgon2Hash(): Promise<string> {
  if (!dummyArgon2HashPromise) {
    dummyArgon2HashPromise = hashPassword("agent-remote-dummy-argon2-timing-secret");
  }
  return dummyArgon2HashPromise;
}

/**
 * Verifies a username + password pair directly against the better-auth
 * `user` + `account` (providerId = "credential") tables using Argon2id.
 * Always runs a dummy Argon2id verification when the user does not exist,
 * is banned, or has no password record so username enumeration timing
 * differences are eliminated.
 */
export async function verifyUserPassword(
  db: AppDatabase,
  username: string,
  password: string,
): Promise<VerifiedCredentialUser | null> {
  const normalized = username.trim().toLowerCase();
  if (!password) {
    return null;
  }

  if (!normalized) {
    await verifyPassword({ hash: await getDummyArgon2Hash(), password });
    return null;
  }

  const foundUser = db
    .select()
    .from(user)
    .where(eq(user.username, normalized))
    .get();

  if (!foundUser || foundUser.banned) {
    await verifyPassword({ hash: await getDummyArgon2Hash(), password });
    return null;
  }

  const credentialAccount = db
    .select()
    .from(account)
    .where(and(eq(account.userId, foundUser.id), eq(account.providerId, "credential")))
    .get();

  if (!credentialAccount?.password) {
    await verifyPassword({ hash: await getDummyArgon2Hash(), password });
    return null;
  }

  const valid = await verifyPassword({
    hash: credentialAccount.password,
    password,
  });

  if (!valid) {
    return null;
  }

  return {
    id: foundUser.id,
    username: foundUser.username ?? normalized,
    name: foundUser.name,
    role: foundUser.role ?? "user",
    disabledAgents: foundUser.disabledAgents,
  };
}
