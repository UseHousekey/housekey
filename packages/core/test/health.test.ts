import { describe, expect, it } from 'vitest';
import { createHousekey, type HkDb } from '@housekey/core/internal';
import { cookieHeader, emptyDb, makeCore, ORIGIN, queryRows } from '../../../test/support/helpers';

/** A database whose every use fails, as when the file or D1 is unreachable. */
const unreachableDb: HkDb = new Proxy({} as HkDb, {
  get() {
    throw new Error('database unreachable');
  },
});

describe('health endpoint', () => {
  it('answers ok with no-store and no instance details before setup', async () => {
    const core = await makeCore({ setupComplete: false });
    const res = await core.request('/api/hk/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Set-Cookie')).toBeNull();
  });

  it('answers ok after setup, for HEAD, and ignores cookies and Origin', async () => {
    const core = await makeCore();
    const get = await core.request('/api/hk/health', { headers: { ...cookieHeader('x'.repeat(43)), Origin: 'https://elsewhere.example' } });
    expect(get.status).toBe(200);
    expect(get.headers.get('Set-Cookie')).toBeNull();
    const head = await core.request('/api/hk/health', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it('does not touch the database, so it answers before migrations and while the database fails', async () => {
    const fresh = createHousekey({ db: await emptyDb(), assets: { fetch: async () => new Response(null, { status: 404 }) } });
    const res = await fresh.fetch(new Request(`${ORIGIN}/api/hk/health`), { platform: { clientIp: '203.0.113.7', waitUntil: () => {} } });
    expect(res.status).toBe(200);
    expect(await queryRows("SELECT name FROM sqlite_master WHERE name = 'hk_migrations'")).toEqual([]);

    const broken = createHousekey({ db: unreachableDb, assets: { fetch: async () => new Response(null, { status: 404 }) } });
    const ok = await broken.fetch(new Request(`${ORIGIN}/api/hk/health`), { platform: { clientIp: '203.0.113.7', waitUntil: () => {} } });
    expect(ok.status).toBe(200);
  });

  it('answers 503 once a request found that the database cannot be migrated', async () => {
    const broken = createHousekey({ db: unreachableDb, assets: { fetch: async () => new Response(null, { status: 404 }) } });
    const platform = { platform: { clientIp: '203.0.113.7', waitUntil: () => {} } };
    const me = await broken.fetch(new Request(`${ORIGIN}/api/me`), platform);
    expect(me.status).toBeGreaterThanOrEqual(500);
    const res = await broken.fetch(new Request(`${ORIGIN}/api/hk/health`), platform);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'error' });
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('retries failed migrations and answers ok again once they succeed', async () => {
    const real = await emptyDb();
    let failing = true;
    const flaky: HkDb = new Proxy(real, {
      get(target, prop) {
        if (failing) throw new Error('database busy');
        const value: unknown = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const core = createHousekey({ db: flaky, assets: { fetch: async () => new Response(null, { status: 404 }) } });
    const platform = { platform: { clientIp: '203.0.113.7', waitUntil: () => {} } };
    expect((await core.fetch(new Request(`${ORIGIN}/api/me`), platform)).status).toBeGreaterThanOrEqual(500);
    failing = false;
    const res = await core.fetch(new Request(`${ORIGIN}/api/hk/health`), platform);
    expect(res.status).toBe(200);
    expect(await queryRows("SELECT name FROM sqlite_master WHERE name = 'hk_migrations'")).toHaveLength(1);
    const me = await core.fetch(new Request(`${ORIGIN}/api/me`), platform);
    expect(await me.json()).toMatchObject({ error: 'setup_required' });
  });

  it('only answers GET and HEAD', async () => {
    const core = await makeCore();
    const res = await core.request('/api/hk/health', { method: 'POST', headers: { Origin: ORIGIN } });
    expect(res.status).toBe(404);
    expect(await core.request('/api/hk/health/')).toHaveProperty('status', 404);
  });
});
