import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createWorker, type CloudflareEnv } from '@housekey/cloudflare';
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
import { emptyDb } from '../../../test/support/helpers';

const testMigration: Migration = {
  id: 'test/0001_counter',
  sql: `CREATE TABLE test_counter (id INTEGER PRIMARY KEY, note TEXT NOT NULL);
--> statement-breakpoint
INSERT INTO test_counter (note) VALUES ('applied');`,
};

async function tableNames(): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all<{ name: string }>();
  return results.map((r) => r.name);
}

async function appliedIds(): Promise<string[]> {
  const { results } = await env.DB.prepare('SELECT id FROM hk_migrations ORDER BY id').all<{ id: string }>();
  return results.map((r) => r.id);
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
    const setup = await env.DB.prepare('SELECT id, generated_code, completed_at FROM hk_setup').all();
    expect(setup.results).toEqual([{ id: 1, generated_code: null, completed_at: null }]);
  });

  it('upgrades a database created by the first release without touching its data', async () => {
    const db = await emptyDb();
    await migrate(db, coreMigrations.slice(0, 1));
    await env.DB.prepare("UPDATE hk_setup SET generated_code = 'ABCDEFGHJKMN' WHERE id = 1").run();
    const secret = await env.DB.prepare("SELECT value FROM hk_meta WHERE key = 'hmac_secret'").first<{ value: string }>();

    await migrate(db);
    expect(await appliedIds()).toEqual(coreMigrations.map((m) => m.id));
    expect(coreMigrations.length).toBeGreaterThan(1);
    const setup = await env.DB.prepare('SELECT id, generated_code, completed_at, configured_retired_at FROM hk_setup').all();
    expect(setup.results).toEqual([{ id: 1, generated_code: 'ABCDEFGHJKMN', completed_at: null, configured_retired_at: null }]);
    expect(await env.DB.prepare("SELECT value FROM hk_meta WHERE key = 'hmac_secret'").first<{ value: string }>()).toEqual(secret);
  });

  it('stores a 64-char hex hmac_secret (randomblob works on local D1)', async () => {
    const db = await emptyDb();
    await migrate(db);
    const { results } = await env.DB.prepare("SELECT value FROM hk_meta WHERE key = 'hmac_secret'").all<{ value: string }>();
    expect(results).toHaveLength(1);
    expect(results[0]!.value).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is a no-op when everything is applied', async () => {
    const db = await emptyDb();
    await migrate(db);
    const before = await env.DB.prepare("SELECT value FROM hk_meta WHERE key = 'hmac_secret'").first<string>('value');
    await migrate(db);
    const after = await env.DB.prepare("SELECT value FROM hk_meta WHERE key = 'hmac_secret'").first<string>('value');
    expect(after).toBe(before);
  });

  it('lets two racing runs both succeed with each migration applied once', async () => {
    const db = racingDb(await emptyDb());
    const migrations = [...coreMigrations, testMigration];
    const results = await Promise.allSettled([migrate(db, migrations), migrate(db, migrations)]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(db.uniqueRejections).toBeGreaterThanOrEqual(1);
    expect(await appliedIds()).toEqual([...coreMigrations.map((m) => m.id), testMigration.id].sort());
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM test_counter').first('n')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hk_meta').first('n')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM hk_setup').first('n')).toBe(1);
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

describe('migration failure through the Worker', () => {
  it('answers 500 internal, then succeeds on the next request', async () => {
    await emptyDb();
    let failNextBatch = true;
    const flakyDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === 'batch' && failNextBatch) {
          failNextBatch = false;
          return () => Promise.reject(new Error('simulated D1 outage'));
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const worker = createWorker();
    const testEnv: CloudflareEnv = { DB: flakyDb, ASSETS: env.ASSETS, LOCALE: 'en' };

    const ctx1 = createExecutionContext();
    const first = await worker.fetch!(new Request('https://hk.test/api/me') as never, testEnv, ctx1);
    await waitOnExecutionContext(ctx1);
    expect(first.status).toBe(500);
    expect(await first.json()).toEqual({ error: 'internal' });
    expect(first.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(first.headers.get('Cache-Control')).toBe('private, no-store');
    expect(first.headers.get('Vary')).toMatch(/\bCookie\b/);
    expect(first.headers.get('Content-Security-Policy')).toBe("default-src 'none'; frame-ancestors 'none'; sandbox");
    expect(await tableNames()).not.toContain('hk_person');

    const ctx2 = createExecutionContext();
    const second = await worker.fetch!(new Request('https://hk.test/api/me') as never, testEnv, ctx2);
    await waitOnExecutionContext(ctx2);
    expect(second.status).toBe(503);
    expect(await second.json()).toEqual({ error: 'setup_required' });
    expect(await appliedIds()).toEqual(coreMigrations.map((m) => m.id));
  });

  it('answers a failing first navigation with the HTML error page, then recovers', async () => {
    await emptyDb();
    let failNextBatch = true;
    const flakyDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === 'batch' && failNextBatch) {
          failNextBatch = false;
          return () => Promise.reject(new Error('simulated D1 outage'));
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const worker = createWorker();
    const testEnv: CloudflareEnv = { DB: flakyDb, ASSETS: env.ASSETS, LOCALE: 'en' };
    const first = await worker.fetch!(new Request('https://hk.test/', { headers: { Accept: 'text/html' } }) as never, testEnv, createExecutionContext());
    expect(first.status).toBe(500);
    expect(first.headers.get('Content-Type')).toMatch(/^text\/html/);
    expect(first.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
    expect(await first.text()).toContain('Something went wrong');
    const second = await worker.fetch!(new Request('https://hk.test/', { redirect: 'manual' }) as never, testEnv, createExecutionContext());
    expect(second.status).toBe(302);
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
