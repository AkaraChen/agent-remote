import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import migration0000 from "../../drizzle/0000_harsh_silver_sable.sql" with { type: "text" };
import journal from "../../drizzle/meta/_journal.json" with { type: "json" };

export interface EmbeddedMigration {
  tag: string;
  when: number;
  sql: string;
}

const SQL_BY_TAG: Record<string, string> = {
  "0000_harsh_silver_sable": migration0000,
};

export const EMBEDDED_MIGRATIONS: readonly EmbeddedMigration[] = journal.entries.map((entry) => {
  const sql = SQL_BY_TAG[entry.tag];
  if (sql === undefined) {
    throw new Error(`Missing embedded SQL for migration tag "${entry.tag}"`);
  }
  return {
    tag: entry.tag,
    when: entry.when,
    sql,
  };
});

/**
 * Runs compile-time embedded Drizzle SQL migrations against a SQLite database.
 * Never reads external migration files from disk at runtime, so `bun build --compile`
 * single-file binaries can initialize an empty database from any working directory.
 */
export function runEmbeddedMigrations(sqlite: Database): { applied: string[] } {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT NOT NULL UNIQUE,
      tag TEXT,
      created_at INTEGER NOT NULL
    );
  `);

  const appliedRows = sqlite
    .query<{ hash: string }, []>(`SELECT hash FROM "__drizzle_migrations"`)
    .all();
  const appliedHashes = new Set(appliedRows.map((row) => row.hash));
  const applied: string[] = [];

  for (const migration of EMBEDDED_MIGRATIONS) {
    const hash = createHash("sha256").update(migration.sql).digest("hex");
    if (appliedHashes.has(hash)) {
      continue;
    }

    const statements = migration.sql
      .split("--> statement-breakpoint")
      .map((stmt) => stmt.trim())
      .filter((stmt) => stmt.length > 0);

    const runTx = sqlite.transaction(() => {
      for (const stmt of statements) {
        sqlite.exec(stmt);
      }
      sqlite
        .query(
          `INSERT INTO "__drizzle_migrations" (hash, tag, created_at) VALUES (?, ?, ?)`,
        )
        .run(hash, migration.tag, migration.when);
    });

    runTx();
    applied.push(migration.tag);
  }

  return { applied };
}
