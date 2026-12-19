import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { coreMigrations, hkMeta, migrate } from '@housekey/core/internal';
import { ConfigError } from '../src/config';
import { openDatabase, sqliteDb } from '../src/db';
import { counterMigration } from './fixtures/migrations';

const FIXTURE = join(import.meta.dirname, 'fixtures/db-process.ts');
const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hk-node-db-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Starts the fixture in its own Node process; resolves with its output once it printed `waitFor` (or exited). */
function runProcess(args: string[], waitFor?: string): { output: Promise<string>; exited: Promise<number | null> } {
  const child = spawn(process.execPath, ['--import', TSX, FIXTURE, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  const output = new Promise<string>((resolve, reject) => {
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString();
      if (waitFor && out.includes(waitFor)) resolve(out);
    });
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    void exited.then((code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}: ${err}`))));
  });
  return { output, exited };
}

describe('sqliteDb', () => {
  it('rolls back every statement of a batch when one fails', async () => {
    const db = sqliteDb(openDatabase(':memory:'));
    await db.orm.run(sql`CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT NOT NULL)`);
    await db.orm.run(sql`INSERT INTO t (id, note) VALUES (1, 'before')`);
    const failing = db.batch([
      db.orm.run(sql`INSERT INTO t (id, note) VALUES (2, 'first')`),
      db.orm.run(sql`UPDATE t SET note = 'changed' WHERE id = 1`),
      db.orm.run(sql`INSERT INTO t (id, note) VALUES (1, 'duplicate key')`),
    ]);
    await expect(failing).rejects.toThrow(/UNIQUE constraint failed/);
    expect(await db.orm.all(sql`SELECT id, note FROM t ORDER BY id`)).toEqual([{ id: 1, note: 'before' }]);

    await db.batch([db.orm.run(sql`INSERT INTO t (id, note) VALUES (2, 'second')`)]);
    expect(await db.orm.all(sql`SELECT id FROM t ORDER BY id`)).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('refuses interactive transactions, which would take in other requests\' statements on the shared connection', async () => {
    const database = openDatabase(':memory:');
    const db = sqliteDb(database);
    await expect(db.orm.transaction(async () => {})).rejects.toThrow(/db\.batch/);
    expect(database.isTransaction).toBe(false);
  });

  it('makes orm.batch atomic too, as on D1', async () => {
    const db = sqliteDb(openDatabase(':memory:'));
    await db.orm.run(sql`CREATE TABLE t (id INTEGER PRIMARY KEY)`);
    const orm = db.orm as unknown as { batch(queries: unknown[]): Promise<unknown> };
    await expect(orm.batch([db.orm.run(sql`INSERT INTO t (id) VALUES (1)`), db.orm.run(sql`INSERT INTO t (id) VALUES (1)`)])).rejects.toThrow(/UNIQUE/);
    expect(await db.orm.all(sql`SELECT id FROM t`)).toEqual([]);
    await orm.batch([db.orm.run(sql`INSERT INTO t (id) VALUES (2)`)]);
    expect(await db.orm.all(sql`SELECT id FROM t`)).toEqual([{ id: 2 }]);
  });

  it('returns builder results mapped by column and raw results keyed by name, also inside a batch', async () => {
    const db = sqliteDb(openDatabase(':memory:'));
    await migrate(db);
    const [selected, raw, rawOne, inserted] = await db.batch([
      db.orm.select({ key: hkMeta.key }).from(hkMeta),
      db.orm.all<{ key: string }>(sql`SELECT key FROM hk_meta`),
      db.orm.get<{ n: number }>(sql`SELECT count(*) AS n FROM hk_meta`),
      db.orm.insert(hkMeta).values({ key: 'k', value: 'v' }).returning({ key: hkMeta.key, value: hkMeta.value }),
    ]);
    expect(selected).toEqual([{ key: 'hmac_secret' }]);
    expect(raw).toEqual([{ key: 'hmac_secret' }]);
    expect(rawOne).toEqual({ n: 1 });
    expect(inserted).toEqual([{ key: 'k', value: 'v' }]);
    expect(await db.orm.select().from(hkMeta).where(eq(hkMeta.key, 'k'))).toEqual([{ key: 'k', value: 'v' }]);
    expect(await db.orm.get(sql`SELECT value FROM hk_meta WHERE key = 'k'`)).toEqual({ value: 'v' });
    expect(await db.orm.get(sql`SELECT value FROM hk_meta WHERE key = 'missing'`)).toBeUndefined();
  });

  it('enforces foreign keys, as D1 does', async () => {
    const db = sqliteDb(openDatabase(':memory:'));
    await db.orm.run(sql`CREATE TABLE parent (id INTEGER PRIMARY KEY)`);
    await db.orm.run(sql`CREATE TABLE child (parent_id INTEGER NOT NULL REFERENCES parent(id))`);
    const error = await db.orm.run(sql`INSERT INTO child (parent_id) VALUES (1)`).catch((e: unknown) => e);
    expect(String((error as Error).cause)).toMatch(/FOREIGN KEY constraint failed/);
  });

  it('uses WAL for a file and creates its folder', () => {
    const database = openDatabase(join(dir, 'nested/folder/housekey.db'));
    expect(database.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    database.close();
  });

  it.skipIf(process.platform === 'win32')('creates a new file and folder readable by this user only (POSIX file modes)', async () => {
    const file = join(dir, 'private/housekey.db');
    const database = openDatabase(file);
    const db = sqliteDb(database);
    await db.orm.run(sql`CREATE TABLE t (id INTEGER PRIMARY KEY)`);
    await db.orm.run(sql`INSERT INTO t (id) VALUES (1)`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(`${file}-wal`).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'private')).mode & 0o777).toBe(0o700);
    database.close();
  });

  it('explains a database path that cannot be opened', () => {
    const file = join(dir, 'a-file');
    writeFileSync(file, '');
    expect(() => openDatabase(join(file, 'x.db'))).toThrow(ConfigError);
    expect(() => openDatabase(join(file, 'x.db'))).toThrow(/DATABASE_PATH/);
  });

  it('waits for another process holding the write lock instead of failing', async () => {
    const file = join(dir, 'lock.db');
    const setup = openDatabase(file);
    setup.exec('CREATE TABLE lock_test (note TEXT NOT NULL)');
    setup.close();

    const holder = runProcess(['hold-lock', file, '700'], 'locked');
    await holder.output;
    const database = openDatabase(file);
    const db = sqliteDb(database);
    const started = Date.now();
    await db.batch([db.orm.run(sql`INSERT INTO lock_test (note) VALUES ('from this process')`)]);
    expect(Date.now() - started).toBeGreaterThan(300);
    expect(await db.orm.all(sql`SELECT note FROM lock_test ORDER BY rowid`)).toEqual([{ note: 'from the other process' }, { note: 'from this process' }]);
    database.close();
    expect(await holder.exited).toBe(0);
  }, 20_000);

  it('lets several processes migrate one new file at once, applying each migration once', async () => {
    const file = join(dir, 'race.db');
    const startAt = String(Date.now() + 1500);
    const runs = Array.from({ length: 4 }, () => runProcess(['migrate', file, startAt]).output);
    expect(await Promise.all(runs)).toEqual(Array(4).fill('migrated\n'));

    const database = openDatabase(file);
    const ids = database.prepare('SELECT id FROM hk_migrations ORDER BY id').all().map((r) => r.id);
    expect(ids).toEqual([...coreMigrations.map((m) => m.id), counterMigration.id].sort());
    expect(database.prepare('SELECT count(*) AS n FROM test_counter').get()).toEqual({ n: 1 });
    expect(database.prepare('SELECT count(*) AS n FROM hk_meta').get()).toEqual({ n: 1 });
    expect(database.prepare('SELECT count(*) AS n FROM hk_setup').get()).toEqual({ n: 1 });
    database.close();
  }, 30_000);
});
