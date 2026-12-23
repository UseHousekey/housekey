import { env, exports } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { createWorker, d1Db, plainHttpResponse, type CloudflareEnv } from '@housekey/cloudflare';
import { invites, people, remoteModule, roles } from '@housekey/core/internal';
import { helloHandler } from '../../../examples/services/hello/src/app';
import { jwksKeys } from '../../../examples/services/hello/src/verify';
import { completeSetup, emptyDb, migratedDb, serviceContext } from '../../testing/src/helpers';

const ORIGIN = 'https://example.com';

function fetchWorker(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(ORIGIN + path, init));
}

describe('Cloudflare Worker', () => {
  it('migrates an empty database on the first request and runs the full join flow', async () => {
    await emptyDb();
    const first = await fetchWorker('/', { redirect: 'manual' });
    expect(first.status).toBe(302);
    expect(first.headers.get('Location')).toBe('/setup');

    const svc = serviceContext(d1Db(env.DB));
    await completeSetup(svc);
    const person = await people.createPerson(svc, { name: 'Grandma' });
    const invite = await invites.createInvite(svc, person.id);

    const page = await fetchWorker(`/join/${invite.token}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Hi Grandma');

    const joined = await fetchWorker(`/join/${invite.token}`, { method: 'POST', headers: { Origin: ORIGIN }, redirect: 'manual' });
    expect(joined.status).toBe(303);
    const cookie = joined.headers.get('Set-Cookie')!.split(';')[0]!;

    const me = await fetchWorker('/api/me', { headers: { Cookie: cookie } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ person: { id: person.id, name: 'Grandma' }, locale: 'en' });

    // The used link leads Grandma's browser back into the app, and tells a signed-out one it was used.
    const back = await fetchWorker(`/join/${invite.token}`, { headers: { Cookie: cookie }, redirect: 'manual' });
    expect(back.status).toBe(303);
    expect(back.headers.get('Location')).toBe('/');
    const used = await fetchWorker(`/join/${invite.token}`);
    expect(used.status).toBe(410);
    expect(await used.text()).toContain('This link has already been used');
  });

  it('answers the health endpoint before setup', async () => {
    await emptyDb();
    const res = await fetchWorker('/api/hk/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('redirects plain HTTP reads to HTTPS and refuses other plain HTTP requests before the core runs', async () => {
    const read = await exports.default.fetch(new Request('http://example.com/join/abc?x=1', { redirect: 'manual' }));
    expect(read.status).toBe(308);
    expect(read.headers.get('Location')).toBe('https://example.com/join/abc?x=1');
    const head = await exports.default.fetch(new Request('http://example.com/', { method: 'HEAD', redirect: 'manual' }));
    expect(head.status).toBe(308);
    const post = await exports.default.fetch(new Request('http://example.com/join/abc', { method: 'POST', headers: { Origin: 'http://example.com' } }));
    expect(post.status).toBe(403);
    expect(await post.text()).toBe('');
    expect(post.headers.get('Set-Cookie')).toBeNull();
  });

  it('keeps plain HTTP on loopback hosts for local development', () => {
    for (const host of ['localhost:8787', '127.0.0.1:8787', '[::1]:8787', 'hk.localhost']) {
      expect(plainHttpResponse(new Request(`http://${host}/`)), host).toBeNull();
    }
    expect(plainHttpResponse(new Request('https://example.com/'))).toBeNull();
  });

  it('serves framework assets from the ASSETS binding', async () => {
    const res = await env.ASSETS.fetch('https://example.com/_hk/hk.css');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('.hk-card');
  });
});

describe('app serving through the Worker with a generated registry', () => {
  async function joinWithApp(appId: string): Promise<string> {
    // The Worker's core already migrated this isolate, so the test re-creates the tables itself.
    const svc = serviceContext(await migratedDb());
    await completeSetup(svc);
    const person = await people.createPerson(svc, { name: 'Alice', appId });
    const invite = await invites.createInvite(svc, person.id);
    const joined = await fetchWorker(`/join/${invite.token}`, { method: 'POST', headers: { Origin: ORIGIN }, redirect: 'manual' });
    return joined.headers.get('Set-Cookie')!.split(';')[0]!;
  }

  it('serves the app document, its files and its manifest', async () => {
    const cookie = await joinWithApp('hello');
    const doc = await fetchWorker('/', { headers: { Cookie: cookie, 'Sec-Fetch-Mode': 'navigate' } });
    expect(doc.status).toBe(200);
    const html = await doc.text();
    expect(html).toContain('<base href="/apps/hello/">');
    expect(html).toContain('<meta name="hk-runtime" data-locale="en" data-view-as="0">');

    const deepLink = await fetchWorker('/apps/hello/some/route', { headers: { Cookie: cookie, 'Sec-Fetch-Mode': 'navigate' } });
    expect(await deepLink.text()).toContain('data-app="hello"');

    const script = await fetchWorker('/apps/hello/app.js', { headers: { 'Sec-Fetch-Mode': 'cors' } });
    expect(script.status).toBe(200);
    expect(await script.text()).toContain("from '/_hk/client.js'");

    const missing = await fetchWorker('/apps/hello/missing.js', { headers: { Cookie: cookie, 'Sec-Fetch-Mode': 'no-cors' } });
    expect(missing.status).toBe(404);
    expect(missing.headers.get('Cache-Control')).toBe('no-store');

    expect((await fetchWorker('/apps/hello/index.html', { headers: { 'Sec-Fetch-Mode': 'no-cors' } })).status).toBe(404);

    const manifest = await fetchWorker('/manifest/hello.webmanifest');
    expect(manifest.headers.get('Set-Cookie')).toBeNull();
    expect(await manifest.json()).toMatchObject({
      id: '/',
      start_url: '/',
      scope: '/',
      name: 'Hello (test fixture)',
      theme_color: '#2554d9',
      icons: [{ src: '/apps/hello/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }],
    });
  });

  it('gives a join link a preview with an absolute icon URL that loads without a cookie, and serves join.html with its policy', async () => {
    const svc = serviceContext(await migratedDb());
    await completeSetup(svc);
    const alice = await people.createPerson(svc, { name: 'Alice', appId: 'hello' });
    const invite = await invites.createInvite(svc, alice.id);
    const page = await (await fetchWorker(`/join/${invite.token}`, { headers: { 'User-Agent': 'facebookexternalhit/1.1 Facebot Twitterbot/1.0' } })).text();
    const image = /<meta property="og:image" content="([^"]+)">/.exec(page)?.[1];
    expect(image).toBe(`${ORIGIN}/apps/hello/icon-512.png`);
    expect(page).not.toMatch(/<meta property="og:[^>]*Alice/);
    const icon = await exports.default.fetch(new Request(image!));
    expect(icon.status).toBe(200);
    expect(icon.headers.get('Content-Type')).toBe('image/png');
    expect(icon.headers.get('Set-Cookie')).toBeNull();
    expect((await fetchWorker('/apps/second/join.html')).status).toBe(404);

    const bob = await people.createPerson(svc, { name: 'Bob', appId: 'second' });
    const templated = await fetchWorker(`/join/${(await invites.createInvite(svc, bob.id)).token}`);
    expect(templated.headers.get('Content-Security-Policy')).toMatch(/^default-src 'none'; script-src https:\/\/example\.com\/_hk\/clear\.js; .*style-src https:\/\/example\.com\/_hk\/hk\.css /);
    expect(await templated.text()).toContain('<h1>Hi Bob</h1>');
  });

  it('ships the framework files built by the build', async () => {
    for (const path of ['/_hk/boot.js', '/_hk/client.js', '/_hk/offline.html', '/_hk/theme/hello.css', '/_hk/icon.svg', '/sw.js']) {
      const res = await env.ASSETS.fetch(`https://example.com${path}`);
      expect(res.status, path).toBe(200);
    }
  });
});

describe('module secrets and the client IP through the Worker', () => {
  async function signedIn(): Promise<string> {
    const svc = serviceContext(await migratedDb());
    await completeSetup(svc);
    const person = await people.createPerson(svc, { name: 'Bob' });
    const invite = await invites.createInvite(svc, person.id);
    const joined = await fetchWorker(`/join/${invite.token}`, { method: 'POST', headers: { Origin: ORIGIN }, redirect: 'manual' });
    return joined.headers.get('Set-Cookie')!.split(';')[0]!;
  }

  it('passes CF-Connecting-IP as the client IP, and null without the header', async () => {
    const cookie = await signedIn();
    const withIp = await fetchWorker('/api/probe', { headers: { Cookie: cookie, 'CF-Connecting-IP': '2001:db8:5:6::9' } });
    expect(await withIp.json()).toEqual({ clientIp: '2001:db8:5:6::9', secrets: ['PROBE_TOKEN'] });
    const without = await fetchWorker('/api/probe', { headers: { Cookie: cookie } });
    expect(await without.json()).toEqual({ clientIp: null, secrets: ['PROBE_TOKEN'] });
  });

  it('reads module secrets from the Worker environment: a missing one makes only that module answer 503', async () => {
    const cookie = await signedIn();
    const missing = await fetchWorker('/api/unconfigured', { headers: { Cookie: cookie } });
    expect(missing.status).toBe(503);
    expect(await missing.json()).toEqual({ error: 'module_unconfigured' });
    expect((await fetchWorker('/api/probe', { headers: { Cookie: cookie } })).status).toBe(200);
  });

  it('keeps a secret value out of the 500 a throwing handler causes', async () => {
    const cookie = await signedIn();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await fetchWorker('/api/probe/fail', { headers: { Cookie: cookie } });
    errors.mockRestore();
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ error: 'internal' });
    expect(body).not.toContain(String((env as unknown as Record<string, unknown>).PROBE_TOKEN));
  });
});

describe('remote modules through the Worker', () => {
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
  const hello = (target: { binding: string } | { secret: string }) =>
    remoteModule({ id: 'hello', permissions: [{ id: 'hello.greet', description: 'Be greeted' }], target, clientIp: true });

  async function signedIn(fetchWith: (path: string, init?: RequestInit) => Promise<Response>): Promise<string> {
    const svc = serviceContext(await migratedDb());
    await completeSetup(svc);
    const person = await people.createPerson(svc, { name: 'Alice' });
    const role = await roles.createRole(svc, { name: 'greeters', permissions: ['hello.greet'] });
    await roles.assignRole(svc, person.id, role.id);
    const invite = await invites.createInvite(svc, person.id);
    const joined = await fetchWith(`/join/${invite.token}`, { method: 'POST', headers: { Origin: ORIGIN }, redirect: 'manual' });
    return joined.headers.get('Set-Cookie')!.split(';')[0]!;
  }

  it('forwards through a service binding; the service verifies the token against /api/hk/jwks', async () => {
    const worker = createWorker({ modules: [hello({ binding: 'HELLO' })] });
    const seen: Request[] = [];
    const keys = jwksKeys(`${ORIGIN}/api/hk/jwks`, { fetch: ((url: string) => call(new URL(url).pathname)) as typeof fetch });
    const service = helloHandler({ issuer: ORIGIN, audience: 'hello', keys });
    const workerEnv = { ...env, HELLO: { fetch: async (request: Request) => (seen.push(request.clone()), service(request)) } } as unknown as CloudflareEnv;
    const call = (path: string, init?: RequestInit) => worker.fetch!(new Request(ORIGIN + path, init) as never, workerEnv, ctx) as Promise<Response>;
    const cookie = await signedIn(call);
    const res = await call('/api/hello', { headers: { Cookie: cookie, 'CF-Connecting-IP': '198.51.100.8' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ message: 'Hello Alice, you may: hello.greet' });
    expect(res.headers.get('Content-Security-Policy')).toContain('sandbox');
    expect(seen[0]!.url).toBe('https://hello.housekey.internal/');
    expect(seen[0]!.headers.get('Cookie')).toBeNull();
    expect(seen[0]!.headers.get('CF-Connecting-IP')).toBeNull();
    const payload = seen[0]!.headers.get('Authorization')!.split('.')[1]!;
    expect(JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')))).toMatchObject({ aud: 'hello', ip: '198.51.100.8' });
    const echo = await call('/api/hello/echo?a=b', { method: 'POST', headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'text/plain' }, body: 'hi' });
    expect(await echo.json()).toEqual({ method: 'POST', path: '/echo', query: '?a=b', body: 'hi', contentType: 'text/plain' });
  });

  it('forwards a URL target through the fetch it was given, with a token and without the cookie', async () => {
    const seen: Request[] = [];
    const worker = createWorker({
      modules: [remoteModule({ id: 'hello', permissions: [{ id: 'hello.greet', description: 'Be greeted' }], target: 'https://hello.example.net/base' })],
      fetch: async (request) => (seen.push(request), Response.json({ ok: true })),
    });
    const call = (path: string, init?: RequestInit) => worker.fetch!(new Request(ORIGIN + path, init) as never, env as unknown as CloudflareEnv, ctx) as Promise<Response>;
    const cookie = await signedIn(call);
    const res = await call('/api/hello/x?y=1', { headers: { Cookie: cookie } });
    expect(await res.json()).toEqual({ ok: true });
    expect(seen[0]!.url).toBe('https://hello.example.net/base/x?y=1');
    expect(seen[0]!.headers.get('Authorization')).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(seen[0]!.headers.get('Cookie')).toBeNull();
  });

  it('answers 503 for a binding the Worker lacks, and for the test entry while HELLO_URL is not set', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const worker = createWorker({ modules: [hello({ binding: 'MISSING' })] });
      const call = (path: string, init?: RequestInit) => worker.fetch!(new Request(ORIGIN + path, init) as never, env as unknown as CloudflareEnv, ctx) as Promise<Response>;
      const cookie = await signedIn(call);
      expect((await call('/api/hello', { headers: { Cookie: cookie } })).status).toBe(503);
      expect(errors.mock.calls.flat().join('\n')).toContain('no service binding named MISSING');
      expect((await fetchWorker('/api/hello', { headers: { Cookie: cookie } })).status).toBe(503);
    } finally {
      errors.mockRestore();
    }
  });

  it('serves the JWKS of the test entry without a session', async () => {
    const res = await fetchWorker('/api/hk/jwks');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { keys: unknown[] }).keys).toHaveLength(1);
  });
});
