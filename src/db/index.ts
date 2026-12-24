import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { eq } from "drizzle-orm";
import { runEmbeddedMigrations } from "./migrate.ts";
import { schema, serverSettings, type Schema } from "./schema.ts";

export type AppDatabase = BunSQLiteDatabase<Schema>;

export interface DatabaseContext {
  sqlite: Database;
  db: AppDatabase;
  close: () => void;
}

export function openDatabase(dbPath: string): DatabaseContext {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  }

  const sqlite = new Database(dbPath, { create: true });
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");

  const db = drizzle(sqlite, { schema });
  runEmbeddedMigrations(db);

  // Ensure singleton server_settings row exists with a persistent authSecret
  const existing = db.select().from(serverSettings).where(eq(serverSettings.id, 1)).get();
  if (!existing) {
    db.insert(serverSettings)
      .values({
        id: 1,
        globalDisabledAgents: "[]",
        publicSshHost: process.env.AGENT_REMOTE_PUBLIC_SSH_HOST || "localhost:2222",
        authSecret: randomBytes(32).toString("hex"),
        updatedAt: new Date(),
      })
      .run();
  } else if (!existing.authSecret) {
    db.update(serverSettings)
      .set({
        authSecret: randomBytes(32).toString("hex"),
        updatedAt: new Date(),
      })
      .where(eq(serverSettings.id, 1))
      .run();
  }

  if (dbPath !== ":memory:" && process.platform !== "win32") {
    for (const candidate of [
      dbPath,
      `${dbPath}-wal`,
      `${dbPath}-shm`,
      `${dbPath}-journal`,
    ]) {
      if (existsSync(candidate)) {
        chmodSync(candidate, 0o600);
      }
    }
  }

  return {
    sqlite,
    db,
    close: () => sqlite.close(),
  };
}

export { schema } from "./schema.ts";
export * from "./schema.ts";
