import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type { HkDb } from '@housekey/core';
import { schema } from '@housekey/core/internal';
import { is } from 'drizzle-orm';
import { SQLiteRaw } from 'drizzle-orm/sqlite-core/query-builders/raw';
import { drizzle } from 'drizzle-orm/sqlite-proxy';
import { ConfigError } from './config';

type Method = 'run' | 'all' | 'values' | 'get';

interface PreparedItem {
  getQuery(): { sql: string; params: unknown[]; method?: Method };
  mapResult(result: unknown, isFromBatch: boolean): unknown;
  isResponseInArrayMode(): boolean;
}

/** How long a statement waits for another process holding the write lock (for example a second container migrating the same file). */
export const BUSY_TIMEOUT_MS = 10_000;

/**
 * Opens (and creates) a SQLite file for Housekey: WAL journal so reads never wait for a writer,
 * foreign keys on (as on D1), and a busy timeout instead of failing at once when another
 * connection holds the write lock. A new folder and file are readable by this user only: the file
 * holds the instance secret and, while setup is open, the setup code. Throws a {@link ConfigError}
 * when the file cannot be created or opened.
 */
export function openDatabase(path: string): DatabaseSync {
  if (path === ':memory:') return new DatabaseSync(path, { enableForeignKeyConstraints: true });
  let database: DatabaseSync | undefined;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // SQLite gives the -wal and -shm files the main file's mode. An existing file keeps its mode: the operator may have chosen it.
    if (!existsSync(path)) closeSync(openSync(path, 'a', 0o600));
    database = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: BUSY_TIMEOUT_MS });
    enableWal(database);
    return database;
  } catch (error) {
    database?.close();
    throw new ConfigError(
      `Cannot open the database at ${resolve(path)} (DATABASE_PATH): ${(error as Error).message}. Check that the folder exists or can be created and that this server's user may write to it (in a container: is the volume mounted and writable?)`,
    );
  }
}

const SQLITE_BUSY = 5;

/**
 * Switching a new file to WAL needs an exclusive lock and fails at once, without the busy timeout,
 * while another process (a second container starting on the same volume) holds a lock. Retry instead.
 */
function enableWal(database: DatabaseSync): void {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      database.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== SQLITE_BUSY || Date.now() > deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function bindable(params: unknown[]): SQLInputValue[] {
  return params.map((value) => {
    if (value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    return value as SQLInputValue;
  });
}

function plain(row: unknown): unknown {
  return row && typeof row === 'object' && !Array.isArray(row) ? { ...row } : row;
}

/**
 * Runs one statement. Query builders map columns by position, so they get rows as arrays; raw
 * `sql` queries read columns by name, as with D1, so they get objects.
 */
function execute(database: DatabaseSync, sql: string, params: unknown[], method: Method, arrays: boolean): { rows: unknown } {
  const statement: StatementSync = database.prepare(sql);
  statement.setReturnArrays(arrays || method === 'values');
  const values = bindable(params);
  if (method === 'run') {
    statement.run(...values);
    return { rows: [] };
  }
  if (method === 'get') return { rows: plain(statement.get(...values)) };
  return { rows: statement.all(...values).map(plain) };
}

/**
 * Wraps a node:sqlite database in the core's database port. `batch` runs its statements in one
 * `BEGIN IMMEDIATE` transaction: all of them commit or none do, and since node:sqlite is
 * synchronous no other query on this connection can run in between.
 */
export function sqliteDb(database: DatabaseSync): HkDb {
  const orm = drizzle(async (sql, params, method) => execute(database, sql, params, method, true) as { rows: never[] }, { schema });
  const session = (orm as unknown as { session: { prepareQuery: (...args: unknown[]) => { client: unknown } } }).session;
  const prepareQuery = session.prepareQuery.bind(session);
  // The proxy driver gives its callback no way to tell builder queries from raw ones; the prepared query knows.
  session.prepareQuery = (...args: unknown[]) => {
    const prepared = prepareQuery(...args);
    const arrays = args[3] === true;
    prepared.client = async (sql: string, params: unknown[], method: Method) => execute(database, sql, params, method, arrays);
    return prepared;
  };

  const hkDb: HkDb = {
    orm: orm as unknown as HkDb['orm'],
    batch: async (queries) => {
      const prepared = queries.map((q) => (q as unknown as { _prepare(): PreparedItem })._prepare());
      const results: unknown[] = [];
      database.exec('BEGIN IMMEDIATE');
      try {
        for (const item of prepared) {
          const query = item.getQuery();
          const method = query.method ?? 'run';
          const raw = is(item, SQLiteRaw);
          const result = execute(database, query.sql, query.params, method, !raw && item.isResponseInArrayMode());
          // A raw `get` in a batch reads the first row of a list; a prepared one reads the row itself.
          results.push(raw && method === 'get' ? { rows: result.rows === undefined ? [] : [result.rows] } : result);
        }
        database.exec('COMMIT');
      } catch (error) {
        if (database.isTransaction) database.exec('ROLLBACK');
        throw error;
      }
      return results.map((result, i) => prepared[i]!.mapResult(result, true)) as never;
    },
  };
  const mutable = orm as unknown as { transaction: unknown; batch: unknown };
  // A transaction held open across awaits would take in other requests' statements on this one connection.
  mutable.transaction = async () => {
    throw new Error('Interactive transactions are not supported (Cloudflare D1 has none either); use db.batch([...]) for atomic writes');
  };
  mutable.batch = (queries: Parameters<HkDb['batch']>[0]) => hkDb.batch(queries);
  return hkDb;
}
