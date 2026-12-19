import { describe, expect, it } from 'vitest';
import {
  coreMigrations,
  createHousekey,
  createMigrationGate,
  lintCoreMigrationSql,
  migrate,
  MigrationError,
  splitStatements,
  type HkDb,
  type Migration,
} from '@housekey/core/internal';
import { emptyDb, execute, queryRows } from '../../../test/support/helpers';

const testMigration: Migration = {
  id: 'test/0001_counter',
  sql: `CREATE TABLE test_counter (id INTEGER PRIMARY KEY, note TEXT NOT NULL);
--> statement-breakpoint
INSERT INTO test_counter (note) VALUES ('applied');`,
};

async function tableNames(): Promise<string[]> {
  const results = await queryRows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
  return results.map((r) => r.name);
}

async function appliedIds(): Promise<string[]> {
  const results = await queryRows<{ id: string }>('SELECT id FROM hk_migrations ORDER BY id');
  return results.map((r) => r.id);
}

async function hmacSecret(): Promise<string | undefined> {
  const rows = await queryRows<{ value: string }>("SELECT value FROM hk_meta WHERE key = 'hmac_secret'");
  return rows[0]?.value;
}

/**
 * Forces a real race: the first two reads of `hk_migrations` wait for each other, so both runs see
 * the same pending list before either writes. Counts batches rejected by the UNIQUE key.
 */
function racingDb(inner: HkDb): HkDb & { uniqueRejections: number } {
  let arrived = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const orm = new Proxy(inner.orm, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown;
      if (prop !== 'all' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
      return (...args: unknown[]) => {
        const query = (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        if (arrived >= 2) return query;
        arrived++;
        if (arrived === 2) release();
        return Promise.resolve(query).then(async (rows) => {
          await barrier;
          return rows;
        });
      };
    },
  });
  const wrapped = {
    orm,
    uniqueRejections: 0,
    batch: (async (queries) => {
      try {
        return await inner.batch(queries);
      } catch (error) {
        const text = String(error) + String((error as Error).cause ?? '');
        if (/UNIQUE constraint failed/.test(text)) wrapped.uniqueRejections++;
        throw error;
      }
    }) as HkDb['batch'],
  };
  return wrapped;
}

describe('migrate', () => {
  it('applies every migration to an empty database', async () => {
    const db = await emptyDb();
    await migrate(db);
    const tables = await tableNames();
    for (const t of [
      'hk_meta',
      'hk_person',
      'hk_role',
      'hk_person_role',
      'hk_person_permission',
      'hk_invite',
      'hk_session',
      'hk_pair_code',
      'hk_passkey',
      'hk_challenge',
      'hk_rate',
      'hk_audit',
      'hk_setup',
      'hk_migrations',
    ]) {
      expect(tables).toContain(t);
    }
    expect(await appliedIds()).toEqual(coreMigrations.map((m) => m.id));
    expect(await queryRows('SELECT id, generated_code, completed_at FROM hk_setup')).toEqual([{ id: 1, generated_code: null, completed_at: null }]);
  });

  it('upgrades a database created by the first release without touching its data', async () => {
    const db = await emptyDb();
    await migrate(db, coreMigrations.slice(0, 1));
    await execute("UPDATE hk_setup SET generated_code = 'ABCDEFGHJKMN' WHERE id = 1");
    const secret = await hmacSecret();

    await migrate(db);
    expect(await appliedIds()).toEqual(coreMigrations.map((m) => m.id));
    expect(coreMigrations.length).toBeGreaterThan(1);
    expect(await queryRows('SELECT id, generated_code, completed_at, configured_retired_at FROM hk_setup')).toEqual([{ id: 1, generated_code: 'ABCDEFGHJKMN', completed_at: null, configured_retired_at: null }]);
    expect(await hmacSecret()).toBe(secret);
  });

  it('stores a 64-char hex hmac_secret (randomblob works on the database)', async () => {
    const db = await emptyDb();
    await migrate(db);
    const results = await queryRows<{ value: string }>("SELECT value FROM hk_meta WHERE key = 'hmac_secret'");
    expect(results).toHaveLength(1);
    expect(results[0]!.value).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is a no-op when everything is applied', async () => {
    const db = await emptyDb();
    await migrate(db);
    const before = await hmacSecret();
    await migrate(db);
    const after = await hmacSecret();
    expect(after).toBe(before);
  });

  it('lets two racing runs both succeed with each migration applied once', async () => {
    const db = racingDb(await emptyDb());
    const migrations = [...coreMigrations, testMigration];
    const results = await Promise.allSettled([migrate(db, migrations), migrate(db, migrations)]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(db.uniqueRejections).toBeGreaterThanOrEqual(1);
    expect(await appliedIds()).toEqual([...coreMigrations.map((m) => m.id), testMigration.id].sort());
    for (const table of ['test_counter', 'hk_meta', 'hk_setup']) expect(await queryRows(`SELECT COUNT(*) AS n FROM ${table}`)).toEqual([{ n: 1 }]);
  });

  it('rolls back a failing migration completely and names it', async () => {
    const db = await emptyDb();
    const broken: Migration = {
      id: 'test/0002_broken',
      sql: 'CREATE TABLE test_half (id INTEGER);\n--> statement-breakpoint\nTHIS IS NOT SQL;',
    };
    const error = await migrate(db, [...coreMigrations, broken]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MigrationError);
    expect((error as MigrationError).migrationId).toBe('test/0002_broken');
    expect(await appliedIds()).toEqual(coreMigrations.map((m) => m.id));
    expect(await tableNames()).not.toContain('test_half');
  });
});

describe('createMigrationGate', () => {
  it('runs once while successful', async () => {
    let runs = 0;
    const gate = createMigrationGate(async () => {
      runs++;
    });
    await Promise.all([gate(), gate()]);
    await gate();
    expect(runs).toBe(1);
  });

  it('clears the memo after a failure so the next call retries', async () => {
    let runs = 0;
    const gate = createMigrationGate(async () => {
      runs++;
      if (runs === 1) throw new Error('boom');
    });
    await expect(gate()).rejects.toThrow('boom');
    await expect(gate()).resolves.toBeUndefined();
    await gate();
    expect(runs).toBe(2);
  });
});

describe('core without an adapter', () => {
  it('runs its own migrations before the first request', async () => {
    const db = await emptyDb();
    const app = createHousekey({ db, assets: { fetch: async () => new Response(null, { status: 404 }) } });
    const res = await app.fetch(new Request('https://hk.test/api/me'), { platform: { clientIp: null, waitUntil: () => {} } });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'setup_required' });
    expect(await appliedIds()).toEqual(coreMigrations.map((m) => m.id));
  });
});

describe('lintCoreMigrationSql', () => {
  it('rejects PRAGMA foreign_keys, BEGIN and COMMIT', () => {
    expect(lintCoreMigrationSql('PRAGMA foreign_keys=OFF;')).toHaveLength(1);
    expect(lintCoreMigrationSql('pragma   FOREIGN_KEYS = on;')).toHaveLength(1);
    expect(lintCoreMigrationSql('BEGIN TRANSACTION;\n--> statement-breakpoint\nCREATE TABLE x (a);')).toHaveLength(1);
    expect(lintCoreMigrationSql('CREATE TABLE x (a);\n--> statement-breakpoint\nCOMMIT;')).toHaveLength(1);
    expect(lintCoreMigrationSql('CREATE TABLE x (a); COMMIT;')).toHaveLength(1);
  });

  it('accepts ordinary migrations and defer_foreign_keys', () => {
    expect(lintCoreMigrationSql('PRAGMA defer_foreign_keys = on;\n--> statement-breakpoint\nCREATE TABLE x (begin_at INTEGER);')).toEqual([]);
    expect(lintCoreMigrationSql("INSERT INTO t (note) VALUES ('commit message');")).toEqual([]);
    for (const m of coreMigrations) expect(lintCoreMigrationSql(m.sql)).toEqual([]);
  });

  it('splits on statement breakpoints', () => {
    expect(splitStatements('A;--> statement-breakpoint\nB;\n--> statement-breakpoint\n\n')).toEqual(['A;', 'B;']);
  });
});
