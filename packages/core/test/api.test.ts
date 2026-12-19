import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { hkSetup } from '@housekey/core/internal';
import { cookieHeader, joinAs, makeCore, ORIGIN } from '../../../test/support/helpers';

function expectApiHeaders(res: Response) {
  expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  expect(res.headers.get('Vary')).toMatch(/\bCookie\b/);
  expect(res.headers.get('Content-Security-Policy')).toBe("default-src 'none'; frame-ancestors 'none'; sandbox");
}

describe('/api/* responses', () => {
  it('answers unknown routes with 404 JSON', async () => {
    const core = await makeCore();
    for (const [method, path] of [
      ['GET', '/api/x'],
      ['GET', '/api'],
      ['GET', '/api/me/nothing'],
      ['GET', '/api/me/signout'],
      ['POST', '/api/x'],
      ['DELETE', '/api/me'],
    ] as const) {
      const res = await core.request(path, { method, headers: { Origin: ORIGIN } });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
      expect(await res.json()).toEqual({ error: 'not_found' });
      expectApiHeaders(res);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    }
  });

  it('carries nosniff, Vary: Cookie, private no-store and the sandbox CSP on success and errors', async () => {
    const core = await makeCore();
    const { token } = await joinAs(core, 'Alice');
    const responses = [
      await core.request('/api/me', { headers: cookieHeader(token) }),
      await core.request('/api/me'),
      await core.request('/api/me', { method: 'HEAD', headers: cookieHeader(token) }),
      await core.request('/api/me/signout', { method: 'POST' }),
    ];
    expect(responses.map((r) => r.status)).toEqual([200, 401, 200, 403]);
    for (const res of responses) {
      expectApiHeaders(res);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    }
  });

  it('answers HEAD without a body', async () => {
    const core = await makeCore();
    const { token } = await joinAs(core, 'Alice');
    const res = await core.request('/api/me', { method: 'HEAD', headers: cookieHeader(token) });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('turns unexpected errors into 500 internal (JSON for the API, a page otherwise)', async () => {
    const core = await makeCore();
    const { token } = await joinAs(core, 'Alice');
    await env.DB.prepare('DROP TABLE hk_person_permission').run();
    const api = await core.request('/api/me', { headers: cookieHeader(token) });
    expect(api.status).toBe(500);
    expect(await api.json()).toEqual({ error: 'internal' });
    expectApiHeaders(api);
    const page = await core.request('/', { headers: cookieHeader(token) });
    expect(page.status).toBe(500);
    expect(page.headers.get('Content-Type')).toMatch(/^text\/html/);
    expect(await page.text()).toContain('Something went wrong');
  });
});

describe('setup gate', () => {
  it('redirects / to /setup and answers 503 elsewhere while setup is open', async () => {
    const core = await makeCore({ setupComplete: false });
    const root = await core.request('/');
    expect(root.status).toBe(302);
    expect(root.headers.get('Location')).toBe('/setup');
    expect(root.headers.get('Cache-Control')).toBe('no-store');

    const me = await core.request('/api/me');
    expect(me.status).toBe(503);
    expect(me.headers.get('Cache-Control')).toBe('no-store');
    expect(await me.json()).toEqual({ error: 'setup_required' });
    expectApiHeaders(me);

    for (const path of ['/join/' + 'A'.repeat(43), '/api/x', '/pair', '/manifest/x.webmanifest', '/admin', '/apps/x/']) {
      const res = await core.request(path);
      expect(res.status, path).toBe(503);
      expect(res.headers.get('Cache-Control'), path).toBe('no-store');
    }
    const post = await core.request('/join/' + 'A'.repeat(43), { method: 'POST', headers: { Origin: ORIGIN } });
    expect(post.status).toBe(503);
  });

  it('serves the /setup page and framework assets while open', async () => {
    const core = await makeCore({ setupComplete: false });
    const setup = await core.request('/setup');
    expect(setup.status).toBe(200);
    expect(setup.headers.get('Content-Type')).toMatch(/^text\/html/);
    expect(await setup.text()).toContain('<script src="/_hk/setup.js" defer></script>');
    const asset = await core.request('/_hk/hk.css');
    expect(await asset.text()).toBe('asset-fallback');
  });

  it('opens the site once setup is complete and hides /setup', async () => {
    const core = await makeCore({ setupComplete: false });
    expect((await core.request('/')).status).toBe(302);
    await core.svc.db.orm.update(hkSetup).set({ completedAt: core.clock.now }).where(eq(hkSetup.id, 1));
    expect((await core.request('/')).status).toBe(200);
    expect((await core.request('/api/me')).status).toBe(401);
    expect((await core.request('/setup')).status).toBe(404);
  });

  it('caches completion per instance while /setup still reads the database', async () => {
    const core = await makeCore();
    expect((await core.request('/')).status).toBe(200);
    await core.svc.db.orm.update(hkSetup).set({ completedAt: null }).where(eq(hkSetup.id, 1));
    expect((await core.request('/')).status).toBe(200);
    expect((await core.request('/setup')).status).toBe(200);
  });
});

describe('asset fallthrough', () => {
  it('hands unmatched paths to the assets port', async () => {
    const core = await makeCore();
    const res = await core.request('/_hk/missing.css');
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('asset-fallback');
  });
});
