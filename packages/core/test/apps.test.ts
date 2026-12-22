import { beforeEach, describe, expect, it } from 'vitest';
import { AppRegistry, buildManifest, invites, people, RUNTIME_PLACEHOLDER, type HousekeyAppEntry } from '@housekey/core/internal';
import { apps } from '../../../test/generated/registry';
import { cookieHeader, joinAs, makeCore, type TestCore } from '../../testing/src/helpers';

const NAVIGATE = { 'Sec-Fetch-Mode': 'navigate', Accept: 'text/html' };
const hello = apps.find((a) => a.id === 'hello')!;
const second = apps.find((a) => a.id === 'second')!;

let core: TestCore;

beforeEach(async () => {
  core = await makeCore({ apps, assets: { '/apps/hello/app.js': 'console.log(1)' } });
});

async function personWithApp(name: string, appId: string | null) {
  const joined = await joinAs(core, name);
  await people.setPersonApp(core.svc, joined.personId, appId);
  return joined;
}

describe('app document at /', () => {
  it('serves each person their own app with its manifest link', async () => {
    const alice = await personWithApp('Alice', 'hello');
    const bob = await personWithApp('Bob', 'second');
    const a = await core.request('/', { headers: { ...NAVIGATE, ...cookieHeader(alice.token) } });
    const b = await core.request('/', { headers: { ...NAVIGATE, ...cookieHeader(bob.token) } });
    const aBody = await a.text();
    const bBody = await b.text();
    expect(aBody).toContain(`<link rel="manifest" href="/manifest/hello.webmanifest?v=${hello.version}">`);
    expect(aBody).toContain('<base href="/apps/hello/">');
    expect(aBody).toContain('data-app="hello"');
    expect(bBody).toContain(`<link rel="manifest" href="/manifest/second.webmanifest?v=${second.version}">`);
    expect(bBody).toContain('<base href="/apps/second/">');
    expect(aBody).not.toEqual(bBody);
  });

  it('fills in the runtime meta tag with the locale', async () => {
    const nlCore = await makeCore({ apps, locale: 'nl' });
    const joined = await joinAs(nlCore, 'Oma');
    await people.setPersonApp(nlCore.svc, joined.personId, 'hello');
    const body = await (await nlCore.request('/', { headers: { ...NAVIGATE, ...cookieHeader(joined.token) } })).text();
    expect(body).toContain('<meta name="hk-runtime" data-locale="nl" data-view-as="0">');
    expect(body).not.toContain(RUNTIME_PLACEHOLDER);
  });

  it('sends the app document headers with the baseline CSP', async () => {
    const alice = await personWithApp('Alice', 'hello');
    const res = await core.request('/', { headers: { ...NAVIGATE, ...cookieHeader(alice.token) } });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('Content-Security-Policy')).toBe("object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Vary')).toContain('Cookie');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Referrer-Policy')).toBe('same-origin');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('X-Hk-App')).toBe('hello');
    expect(res.headers.get('X-Hk-View-As')).toBeNull();
  });

  it('shows the no-app page for no assignment or an app missing from the build', async () => {
    const alice = await personWithApp('Alice', null);
    const bob = await personWithApp('Bob', 'removed-app');
    for (const token of [alice.token, bob.token]) {
      const res = await core.request('/', { headers: { ...NAVIGATE, ...cookieHeader(token) } });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('No app has been assigned to you yet');
    }
  });

  it('shows the welcome page without a session, with a pairing form for an iPhone', async () => {
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
    const body = await (await core.request('/', { headers: { ...NAVIGATE, 'User-Agent': iphone } })).text();
    expect(body).toContain('This is a private site. To get in, open the invite link you received, or ask for a new one.');
    expect(body).toContain('<form method="post" action="/pair">');
    expect(body).toContain('<link rel="icon" href="/_hk/icon.svg" type="image/svg+xml">');
  });
});

describe('/apps/<id>/', () => {
  it('serves the assigned app document for navigations to non-file paths', async () => {
    const alice = await personWithApp('Alice', 'hello');
    for (const path of ['/apps/hello/', '/apps/hello/some/route?x=1']) {
      const res = await core.request(path, { headers: { ...NAVIGATE, ...cookieHeader(alice.token) } });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('data-app="hello"');
    }
  });

  it('serves a navigation without Sec-Fetch-Mode when Accept asks for HTML', async () => {
    const alice = await personWithApp('Alice', 'hello');
    const res = await core.request('/apps/hello/route', { headers: { Accept: 'text/html,*/*', ...cookieHeader(alice.token) } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('data-app="hello"');
  });

  it('redirects a navigation to an app the person is not assigned to', async () => {
    const alice = await personWithApp('Alice', 'hello');
    const res = await core.request('/apps/second/', { headers: { ...NAVIGATE, ...cookieHeader(alice.token) }, redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('redirects navigations without a session to /', async () => {
    const res = await core.request('/apps/hello/', { headers: NAVIGATE, redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/');
  });

  it('answers 404 JSON with no-store to non-navigation requests for missing files', async () => {
    const alice = await personWithApp('Alice', 'hello');
    const cases: Record<string, string>[] = [
      { 'Sec-Fetch-Mode': 'cors', Accept: '*/*' },
      { 'Sec-Fetch-Mode': 'no-cors', Accept: 'text/html' },
      { Accept: 'application/json' },
      {},
    ];
    for (const headers of cases) {
      const res = await core.request('/apps/hello/chunk.js', { headers: { ...headers, ...cookieHeader(alice.token) } });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    }
    const post = await core.request('/apps/hello/api/x', {
      method: 'POST',
      headers: { Origin: 'https://hk.test', ...NAVIGATE, ...cookieHeader(alice.token) },
    });
    expect(post.status).toBe(404);
  });

  it('hands existing files to the assets port', async () => {
    const res = await core.request('/apps/hello/app.js', { headers: { 'Sec-Fetch-Mode': 'no-cors' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('console.log(1)');
  });

  it('redirects /apps/<id> to /apps/<id>/ permanently, keeping the query', async () => {
    const res = await core.request('/apps/hello?a=1', { redirect: 'manual' });
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('/apps/hello/?a=1');
    expect((await core.request('/apps/Not_Valid', { redirect: 'manual' })).status).toBe(404);
  });
});

describe('GET /manifest/<id>.webmanifest', () => {
  it('returns the manifest fields with a stable id and no cookie needed', async () => {
    const res = await core.request('/manifest/second.webmanifest');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/manifest+json; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(await res.json()).toEqual({
      id: '/',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      name: 'Second (test fixture)',
      short_name: 'Second (test fixture)',
      theme_color: '#16803d',
      background_color: '#0b1f12',
      icons: [
        { src: '/apps/second/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/apps/second/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    });
    const helloManifest = (await (await core.request('/manifest/hello.webmanifest')).json()) as Record<string, unknown>;
    expect(helloManifest).toMatchObject({ id: '/', start_url: '/', short_name: 'Hello', description: 'Minimal app used by the Housekey tests.' });
  });

  it('serves the standard manifest description, never the admin-only one', () => {
    const { manifestDescription: _, ...base } = hello;
    expect(buildManifest({ ...base, description: 'For the admin' })).not.toHaveProperty('description');
    expect(buildManifest({ ...base, description: 'For the admin', manifestDescription: 'Standard' }).description).toBe('Standard');
  });

  it('answers 404 for unknown or invalid ids', async () => {
    for (const path of ['/manifest/nope.webmanifest', '/manifest/hello.json', '/manifest/..%2Fhello.webmanifest']) {
      expect((await core.request(path)).status).toBe(404);
    }
  });
});

describe('GET /api/me', () => {
  it('returns the assigned app id and version', async () => {
    const alice = await personWithApp('Alice', 'hello');
    const me = (await (await core.request('/api/me', { headers: cookieHeader(alice.token) })).json()) as { app: unknown };
    expect(me.app).toEqual({ id: 'hello', version: hello.version });
  });

  it('returns app null for an app id that is not in the build', async () => {
    const bob = await personWithApp('Bob', 'removed-app');
    const me = (await (await core.request('/api/me', { headers: cookieHeader(bob.token) })).json()) as { app: unknown };
    expect(me.app).toBeNull();
  });
});

describe('join page', () => {
  it("links the theme CSS of the person's app", async () => {
    const person = await people.createPerson(core.svc, { name: 'Grandma', appId: 'second' });
    const invite = await invites.createInvite(core.svc, person.id);
    const body = await (await core.request(`/join/${invite.token}`)).text();
    expect(body).toContain('<link rel="stylesheet" href="/_hk/hk.css">\n<link rel="stylesheet" href="/_hk/theme/second.css">');
    expect(body).toContain('<link rel="icon" href="/_hk/icon.svg" type="image/svg+xml">');
  });

  it('links no theme CSS without a known app', async () => {
    const person = await people.createPerson(core.svc, { name: 'Grandma', appId: 'unknown-app' });
    const invite = await invites.createInvite(core.svc, person.id);
    expect(await (await core.request(`/join/${invite.token}`)).text()).not.toContain('/_hk/theme/');
  });

  it("says which person the device is signed in as when it holds another person's session", async () => {
    const bob = await joinAs(core, 'Bob <b>');
    const alice = await people.createPerson(core.svc, { name: 'Alice' });
    const invite = await invites.createInvite(core.svc, alice.id);
    const body = await (await core.request(`/join/${invite.token}`, { headers: cookieHeader(bob.token) })).text();
    expect(body).toContain('This device is signed in as Bob &lt;b&gt;. Joining switches it to Alice.');
  });

  it('shows no notice for the same person or a dead cookie, and clears a dead cookie', async () => {
    const alice = await joinAs(core, 'Alice');
    const invite = await invites.createInvite(core.svc, alice.personId);
    const same = await (await core.request(`/join/${invite.token}`, { headers: cookieHeader(alice.token) })).text();
    expect(same).not.toContain('This device is signed in as');

    const bob = await joinAs(core, 'Bob');
    await people.disablePerson(core.svc, bob.personId);
    const dead = await core.request(`/join/${invite.token}`, { headers: cookieHeader(bob.token) });
    expect(await dead.text()).not.toContain('This device is signed in as');
    expect(dead.headers.get('Set-Cookie')).toMatch(/^__Host-hk_session=; Max-Age=0/);

    const unknown = await core.request(`/join/${invite.token}`, { headers: cookieHeader('x'.repeat(43)) });
    expect(await unknown.text()).not.toContain('This device is signed in as');
  });
});

describe('AppRegistry', () => {
  const entry = (overrides: Partial<HousekeyAppEntry>): HousekeyAppEntry => ({ ...hello, ...overrides });

  it('rejects invalid ids, duplicates, colours and documents without the placeholder', () => {
    expect(() => new AppRegistry([entry({ id: '"><script>' })])).toThrow(/invalid app id/);
    expect(() => new AppRegistry([entry({ id: 'Hello' })])).toThrow(/invalid app id/);
    expect(() => new AppRegistry([hello, hello])).toThrow(/duplicate/);
    expect(() => new AppRegistry([entry({ themeColor: 'red' })])).toThrow(/colour/);
    expect(() => new AppRegistry([entry({ document: '<html></html>' })])).toThrow(/placeholder/);
    expect(() => new AppRegistry([entry({ version: 'x' })])).toThrow(/version/);
  });

  it('takes the admin sign-in link once on the welcome page and never on the join page', () => {
    const page = (body: string) => ({ template: { head: '', body, styleHashes: [] } });
    expect(() => new AppRegistry([entry({ welcome: page('<body><main>{{pair}}{{admin}}</main></body>') })])).not.toThrow();
    expect(() => new AppRegistry([entry({ welcome: page('<body><main>{{admin}}{{admin}}</main></body>') })])).toThrow(/invalid welcome page options/);
    expect(() => new AppRegistry([entry({ join: page('<body><main>{{join}}{{admin}}</main></body>') })])).toThrow(/invalid join page options/);
  });

  it('never looks up ids that do not match the pattern', () => {
    const registry = new AppRegistry(apps);
    expect(registry.get('hello')?.id).toBe('hello');
    expect(registry.get('../hello')).toBeNull();
    expect(registry.get(null)).toBeNull();
    expect(registry.manifestJson('HELLO')).toBeNull();
  });
});
