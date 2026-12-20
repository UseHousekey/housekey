import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { HkDb } from '@housekey/core/internal';
import { openDatabase, sqliteDb } from '@housekey/node';

// One in-memory database per process, which for Vitest and node:test means per test file.
const database: DatabaseSync = openDatabase(':memory:');

/** Drops every framework and module table so a test starts from an empty database. */
export async function emptyDb(): Promise<HkDb> {
  const objects = database
    .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'")
    .all() as { name: string; type: string }[];
  database.exec('PRAGMA foreign_keys = off');
  for (const o of objects) database.exec(`DROP ${o.type === 'view' ? 'VIEW' : 'TABLE'} "${o.name}"`);
  database.exec('PRAGMA foreign_keys = on');
  return sqliteDb(database);
}

/** Runs one SQL statement on the test database, bypassing the core. */
export async function execute(sql: string, ...params: unknown[]): Promise<void> {
  database.prepare(sql).run(...(params as SQLInputValue[]));
}

/** Reads rows from the test database, bypassing the core. */
export async function queryRows<T>(sql: string, ...params: unknown[]): Promise<T[]> {
  return database
    .prepare(sql)
    .all(...(params as SQLInputValue[]))
    .map((row) => ({ ...row }) as T);
}
