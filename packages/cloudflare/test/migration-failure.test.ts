import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createWorker, type CloudflareEnv } from '@housekey/cloudflare';
import { coreMigrations } from '@housekey/core/internal';
import { emptyDb, queryRows } from '../../../test/support/helpers';

async function tableNames(): Promise<string[]> {
  return (await queryRows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).map((r) => r.name);
}

async function appliedIds(): Promise<string[]> {
  return (await queryRows<{ id: string }>('SELECT id FROM hk_migrations ORDER BY id')).map((r) => r.id);
}

/** The D1 binding, with its first `batch` call failing. */
function flakyD1(): D1Database {
  let failNextBatch = true;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === 'batch' && failNextBatch) {
        failNextBatch = false;
        return () => Promise.reject(new Error('simulated D1 outage'));
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('migration failure through the Worker', () => {
  it('answers 500 internal, then succeeds on the next request', async () => {
    await emptyDb();
    const worker = createWorker();
    const testEnv: CloudflareEnv = { DB: flakyD1(), ASSETS: env.ASSETS, LOCALE: 'en' };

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
    const worker = createWorker();
    const testEnv: CloudflareEnv = { DB: flakyD1(), ASSETS: env.ASSETS, LOCALE: 'en' };
    const first = await worker.fetch!(new Request('https://hk.test/', { headers: { Accept: 'text/html' } }) as never, testEnv, createExecutionContext());
    expect(first.status).toBe(500);
    expect(first.headers.get('Content-Type')).toMatch(/^text\/html/);
    expect(first.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
    expect(await first.text()).toContain('Something went wrong');
    const second = await worker.fetch!(new Request('https://hk.test/', { redirect: 'manual' }) as never, testEnv, createExecutionContext());
    expect(second.status).toBe(302);
  });
});

describe('module validation in the Worker entry', () => {
  it('stops createWorker with the list of problems', () => {
    const bad = { id: 'admin', name: 'Bad', permissions: [], migrations: [], routes: () => {} };
    expect(() => createWorker({ modules: [bad] })).toThrow(/invalid module configuration[\s\S]*reserved/);
  });
});
