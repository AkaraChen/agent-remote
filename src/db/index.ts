import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { eq } from "drizzle-orm";
import { runEmbeddedMigrations } from "./migrate.ts";
import { schema, serverSettings, type Schema } from "./schema.ts";

export type AppDatabase = BunSQLiteDatabase<Schema>;

export interface DatabaseContext {
  sqlite: Database;
  db: AppDatabase;
  appliedMigrations: string[];
  close: () => void;
}

export function openDatabase(dbPath: string): DatabaseContext {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const sqlite = new Database(dbPath, { create: true });
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");

  const { applied } = runEmbeddedMigrations(sqlite);
  const db = drizzle(sqlite, { schema });

  // Ensure singleton server_settings row exists
  const existing = db.select().from(serverSettings).where(eq(serverSettings.id, 1)).get();
  if (!existing) {
    db.insert(serverSettings)
      .values({
        id: 1,
        globalDisabledAgents: "[]",
        publicSshHost: process.env.AGENT_REMOTE_PUBLIC_SSH_HOST || "localhost:2222",
        agentApiConfigs: "{}",
        updatedAt: new Date(),
      })
      .run();
  }

  return {
    sqlite,
    db,
    appliedMigrations: applied,
    close: () => sqlite.close(),
  };
}

export { schema } from "./schema.ts";
export * from "./schema.ts";
