import { sql } from 'drizzle-orm';
import type { HkDb } from './db';
import { coreMigrations } from './migrations.generated';

export interface Migration {
  /** Unique id, e.g. `hk/0000_init` or `notes/0001_init`. */
  id: string;
  sql: string;
}

export const MIGRATIONS_TABLE_DDL =
  'CREATE TABLE IF NOT EXISTS hk_migrations (id TEXT PRIMARY KEY NOT NULL, applied_at INTEGER NOT NULL)';

export const STATEMENT_BREAKPOINT = '--> statement-breakpoint';

export function splitStatements(source: string): string[] {
  return source
    .split(STATEMENT_BREAKPOINT)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function stripSqlComments(statement: string): string {
  return statement.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
}

/**
 * Checks framework migration SQL. Returns a list of problems (empty when fine).
 * D1 runs each migration inside its own transaction and ignores `PRAGMA foreign_keys` there,
 * so table rebuilds must use `PRAGMA defer_foreign_keys = on` instead.
 */
export function lintMigrationSql(source: string): string[] {
  const problems: string[] = [];
  for (const statement of splitStatements(source)) {
    const code = stripSqlComments(statement);
    if (/\bPRAGMA\s+foreign_keys\b/i.test(code)) {
      problems.push('PRAGMA foreign_keys has no effect inside a migration; use PRAGMA defer_foreign_keys = on');
    }
    if (/^\s*BEGIN\b/i.test(code) || /;\s*BEGIN\b/i.test(code)) {
      problems.push('BEGIN is not allowed: every migration already runs in its own transaction');
    }
    if (/^\s*(COMMIT|END)\b/i.test(code) || /;\s*(COMMIT|END)\b/i.test(code)) {
      problems.push('COMMIT is not allowed: every migration already runs in its own transaction');
    }
  }
  return problems;
}

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth++) {
    const message = current instanceof Error ? current.message : String(current);
    if (/UNIQUE constraint failed/i.test(message)) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

export class MigrationError extends Error {
  constructor(
    readonly migrationId: string,
    cause: unknown,
  ) {
    super(`Migration ${migrationId} failed`, { cause });
    this.name = 'MigrationError';
  }
}

async function readApplied(db: HkDb): Promise<Set<string>> {
  const rows = await db.orm.all<{ id: string }>(sql.raw('SELECT id FROM hk_migrations'));
  return new Set(rows.map((r) => r.id));
}

/**
 * Applies pending migrations. Each migration runs as one atomic batch whose first statement
 * records it in `hk_migrations`, so a concurrent runner fails fast on the UNIQUE key and moves on.
 */
export async function migrate(db: HkDb, migrations: readonly Migration[] = coreMigrations, now: () => number = Date.now) {
  await db.orm.run(sql.raw(MIGRATIONS_TABLE_DDL));
  let applied = await readApplied(db);
  for (const migration of migrations) {
    if (applied.has(migration.id)) continue;
    const statements = splitStatements(migration.sql).map((s) => db.orm.run(sql.raw(s)));
    try {
      await db.batch([
        db.orm.run(sql`INSERT INTO hk_migrations (id, applied_at) VALUES (${migration.id}, ${now()})`),
        ...statements,
      ]);
    } catch (error) {
      if (!isUniqueViolation(error)) throw new MigrationError(migration.id, error);
      applied = await readApplied(db);
      if (!applied.has(migration.id)) throw new MigrationError(migration.id, error);
    }
  }
}

/**
 * Memoises a migration run per isolate. A failed run clears the memo so the next request retries.
 */
export function createMigrationGate(run: () => Promise<void>): () => Promise<void> {
  let pending: Promise<void> | null = null;
  return () => {
    if (!pending) {
      pending = run().catch((error: unknown) => {
        pending = null;
        throw error;
      });
    }
    return pending;
  };
}
