import { createHash } from "node:crypto";
import type { MigrationMeta } from "drizzle-orm/migrator";
import migration0000 from "../../drizzle/0000_harsh_silver_sable.sql" with { type: "text" };
import migration0001 from "../../drizzle/0001_loud_pixie.sql" with { type: "text" };
import migration0002 from "../../drizzle/0002_gray_tiger_shark.sql" with { type: "text" };
import migration0003 from "../../drizzle/0003_sharp_mandroid.sql" with { type: "text" };
import migration0004 from "../../drizzle/0004_workspace_tools_location.sql" with { type: "text" };
import migration0005 from "../../drizzle/0005_pending_fork_seq.sql" with { type: "text" };
import journal from "../../drizzle/meta/_journal.json" with { type: "json" };
import type { AppDatabase } from "./index.ts";

const SQL_BY_TAG: Record<string, string> = {
  "0000_harsh_silver_sable": migration0000,
  "0001_loud_pixie": migration0001,
  "0002_gray_tiger_shark": migration0002,
  "0003_sharp_mandroid": migration0003,
  "0004_workspace_tools_location": migration0004,
  "0005_pending_fork_seq": migration0005,
};

export const EMBEDDED_MIGRATIONS: MigrationMeta[] = journal.entries.map((entry) => {
  const rawSql = SQL_BY_TAG[entry.tag];
  if (rawSql === undefined) {
    throw new Error(`Missing embedded SQL for migration tag "${entry.tag}"`);
  }
  const statements = rawSql
    .split("--> statement-breakpoint")
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0);

  return {
    sql: statements,
    bps: entry.breakpoints,
    folderMillis: entry.when,
    hash: createHash("sha256").update(rawSql).digest("hex"),
  };
});

interface DrizzleInternalMigrator {
  dialect: {
    migrate: (
      migrations: MigrationMeta[],
      session: unknown,
      config: { migrationsTable?: string },
    ) => void;
  };
  session: unknown;
}

/**
 * Runs compile-time embedded Drizzle SQL migrations via Drizzle's native
 * `dialect.migrate()` without reading external migration files from disk.
 */
export function runEmbeddedMigrations(db: AppDatabase): void {
  const internal = db as unknown as DrizzleInternalMigrator;
  internal.dialect.migrate(EMBEDDED_MIGRATIONS, internal.session, {});
}
