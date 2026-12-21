import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { eq } from 'drizzle-orm';
import { createHousekey, hkMeta, ModuleError, remoteModule, roles, SIGNING_KEY_META, upstreamUrl, validateModules, type HousekeyModule, type RemoteModuleOptions } from '@housekey/core/internal';
import { adminApi, makeAdmin } from '../../testing/src/admin';
import { cookieHeader, joinAs, makeCore, migratedDb, ORIGIN, type MakeCoreOptions, type TestCore } from '../../testing/src/helpers';
import { jwksKeys, TokenError, verifyToken, type HousekeyClaims } from '../../../examples/services/hello/src/verify';

const TARGET = 'https://lights.example.net/hk';

interface Seen {
  request: Request;
  body: string;
}

/** A stand-in for the service: records every request and answers with `answer`. */
function upstream(answer: (request: Request) => Response | Promise<Response> = () => Response.json({ ok: true })) {
  const seen: Seen[] = [];
  const fetch = vi.fn(async (request: Request) => {
    seen.push({ request, body: await request.clone().text() });
    return answer(request);
  });
  return { seen, fetch };
}

function lights(options: Partial<RemoteModuleOptions> = {}): HousekeyModule {
  return remoteModule({
    id: 'lights',
    name: 'Lights',
    permissions: [
      { id: 'lights.read', description: 'See the lights' },
      { id: 'lights.switch', description: 'Switch the lights' },
    ],
    target: TARGET,
    ...options,
  });
}

let errors: MockInstance<typeof console.error>;

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  errors.mockRestore();
});

function logged(): string {
  return errors.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
}

async function withPermissions(core: TestCore, name: string, permissions: string[]): Promise<{ personId: string; token: string }> {
  const person = await joinAs(core, name);
  if (permissions.length > 0) {
    const role = await roles.createRole(core.svc, { name: `${name}-role`, permissions });
    await roles.assignRole(core.svc, person.personId, role.id);
  }
  return person;
}

async function setUp(modules: HousekeyModule[], answer?: (request: Request) => Response | Promise<Response>, options: MakeCoreOptions = {}) {
  const service = upstream(answer);
  const core = await makeCore({ modules, fetch: service.fetch, ...options });
  const alice = await withPermissions(core, 'Alice', ['lights.read', 'lights.switch', 'notes.read']);
  return { core, service, alice };
}

function bearer(request: Request): string {
  const match = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '');
  if (!match) throw new Error('no bearer token');
  return match[1]!;
}

function decodeClaims(token: string): Record<string, unknown> {
  const part = token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(atob(part + '='.repeat((4 - (part.length % 4)) % 4))) as Record<string, unknown>;
}

/** Verifies like the example service does, with the keys from this core's `/api/hk/jwks`. */
function verifierFor(core: TestCore) {
  return jwksKeys(`${ORIGIN}/api/hk/jwks`, { fetch: ((input: string) => core.request(new URL(input).pathname)) as typeof fetch });
}

describe('remote module declarations', () => {
  const problems = (modules: HousekeyModule[]): string[] => {
    try {
      validateModules(modules);
      return [];
    } catch (err) {
      expect(err).toBeInstanceOf(ModuleError);
      return (err as ModuleError).problems;
    }
  };

  it('accepts URL, secret and binding targets and adds a secret target to the module secrets', () => {
    expect(problems([lights(), lights({ id: 'other', permissions: [], permission: 'signed-in', target: { url: 'http://192.168.1.20:8123' } })])).toEqual([]);
    const fromSecret = lights({ target: { secret: 'LIGHTS_URL' } });
    expect(fromSecret.secrets).toEqual([{ id: 'LIGHTS_URL', description: expect.objectContaining({ en: expect.stringContaining('URL') }) }]);
    expect(problems([fromSecret])).toEqual([]);
    const declared = lights({ target: { secret: 'LIGHTS_URL' }, secrets: [{ id: 'LIGHTS_URL', description: 'Own words' }] });
    expect(declared.secrets).toEqual([{ id: 'LIGHTS_URL', description: 'Own words' }]);
    expect(problems([lights({ target: { binding: 'LIGHTS' } })])).toEqual([]);
    expect(problems([lights({ target: 'http://homeassistant.local:8123', allowHttp: true })])).toEqual([]);
    expect(problems([lights({ target: 'http://169.254.169.254/latest', allowHttp: true }), lights({ id: 'other', permissions: [], permission: 'signed-in', target: 'http://[fe80::1]', allowHttp: true })])).toEqual([]);
    for (const url of ['http://localhost:8790', 'http://127.0.0.1:1', 'http://[::1]:80/', 'http://10.0.0.5', 'http://172.20.1.1', 'http://[fd12:3456::1]/x']) {
      expect(problems([lights({ target: url })]), url).toEqual([]);
    }
  });

  it('rejects bad targets, options, migrations, routes and a missing permission gate', () => {
    const cases: [HousekeyModule, RegExp][] = [
      [lights({ target: 'http://lights.example.net' }), /must use https:/],
      [lights({ target: 'http://homeassistant.local:8123' }), /must use https:/],
      [lights({ target: 'http://8.8.8.8' }), /must use https:/],
      [lights({ target: 'http://169.254.169.254/latest' }), /must use https:/],
      [lights({ target: 'http://[fe80::1]' }), /must use https:/],
      [lights({ target: 'https://lights.example.net', secrets: [{ id: 'LIGHTS_TOKEN', description: 'x' }] }), /secret "LIGHTS_TOKEN" is not used: Housekey sends no secrets to a remote service/],
      [lights({ target: 'ftp://lights.example.net' }), /must start with https:\/\/ \(or http:\/\/ for a local address\)/],
      [lights({ target: 'https://user:pw@lights.example.net' }), /user name or password/],
      [lights({ target: 'https://lights.example.net/?a=1' }), /query or fragment/],
      [lights({ target: 'not a url' }), /not a valid URL/],
      [lights({ target: { url: 'https://a.example', secret: 'LIGHTS_URL' } as never }), /target must be/],
      [lights({ target: 42 as never }), /target must be/],
      [lights({ target: { binding: 'ASSETS' } }), /not ASSETS or DB/],
      [lights({ target: { binding: 'my-worker' } }), /name of a service binding/],
      [lights({ permission: 'notes.read' }), /permission "notes.read" is not declared/],
      [lights({ permissions: [] }), /needs permission: "signed-in"/],
      [lights({ timeoutMs: 0 }), /timeoutMs/],
      [lights({ timeoutMs: 120_000 }), /timeoutMs/],
      [lights({ maxBodyBytes: 1.5 }), /maxBodyBytes/],
      [lights({ clientIp: 'yes' as never }), /clientIp/],
      [lights({ timeout: 100 } as never), /unknown remote option "timeout"/],
      [{ ...lights(), migrations: [{ id: '0001_init', sql: 'CREATE TABLE lights_x (id TEXT)' }] }, /no migrations/],
      [{ ...lights(), routes: (r) => r.get('/', { permission: 'signed-in' }, (c) => c.json({})) }, /no routes of its own/],
    ];
    for (const [module, message] of cases) {
      const found = problems([module]);
      expect(found, String(message)).toHaveLength(1);
      expect(found[0], String(message)).toMatch(message);
    }
    expect(problems([{ ...lights(), remote: { target: { secret: 'LIGHTS_URL' } } }])).toEqual([
      'module "lights": target secret "LIGHTS_URL" must be one of the module\'s secrets',
    ]);
  });

  it('shares ids, the reserved list and the duplicate check with in-process modules', () => {
    expect(problems([lights({ id: 'admin', permissions: [], permission: 'signed-in' })])).toEqual(['module "admin": "admin" is reserved by the framework']);
    expect(problems([lights(), lights()])).toEqual(['module "lights" is registered twice']);
  });

  it('refuses a binding target where the platform has no service bindings, naming the alternative', async () => {
    const db = await migratedDb();
    expect(() => createHousekey({ db, assets: { fetch: async () => new Response(null, { status: 404 }) }, modules: [lights({ target: { binding: 'LIGHTS' } })] })).toThrow(
      /service binding target only works on Cloudflare; here, give the service's URL instead/,
    );
  });

  it('shows remote modules and their permissions in the admin state', async () => {
    const core = await makeCore({ modules: [lights({ target: { secret: 'LIGHTS_URL' } })], fetch: upstream().fetch });
    const admin = await makeAdmin(core);
    const state = (await (await adminApi(core, admin, 'GET', '/state')).json()) as { modules: unknown[] };
    expect(state.modules).toEqual([
      {
        id: 'lights',
        name: 'Lights',
        permissions: [
          { id: 'lights.read', label: 'lights.read', description: 'See the lights' },
          { id: 'lights.switch', label: 'lights.switch', description: 'Switch the lights' },
        ],
        secrets: [{ id: 'LIGHTS_URL', description: expect.any(String), set: false, optional: false, tooShort: false }],
      },
    ]);
  });
});

describe('forwarding', () => {
  it('forwards method, path, query and body, and passes status and body back', async () => {
    const { core, service, alice } = await setUp([lights()], (request) => new Response(`answer to ${request.method}`, { status: 201, headers: { 'Content-Type': 'text/plain' } }));
    const res = await core.request('/api/lights/rooms/kitchen?on=1&dim=%2030', {
      method: 'POST',
      headers: { ...cookieHeader(alice.token), Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: '{"level":3}',
    });
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('answer to POST');
    expect(service.seen).toHaveLength(1);
    const { request, body } = service.seen[0]!;
    expect(request.method).toBe('POST');
    expect(request.url).toBe('https://lights.example.net/hk/rooms/kitchen?on=1&dim=%2030');
    expect(request.redirect).toBe('manual');
    expect(body).toBe('{"level":3}');
    expect(request.headers.get('Content-Type')).toBe('application/json');
  });

  it('maps the module root, a trailing slash and every method the framework allows', async () => {
    const { core, service, alice } = await setUp([lights()]);
    const send = (path: string, method = 'GET') =>
      core.request(path, { method, headers: { ...cookieHeader(alice.token), Origin: ORIGIN }, ...(method === 'GET' || method === 'HEAD' ? {} : { body: 'x' }) });
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) expect((await send('/api/lights', method)).status, method).toBe(200);
    expect((await send('/api/lights/')).status).toBe(200);
    expect(service.seen.map((s) => `${s.request.method} ${s.request.url}`)).toEqual([
      'GET https://lights.example.net/hk',
      'HEAD https://lights.example.net/hk',
      'POST https://lights.example.net/hk',
      'PUT https://lights.example.net/hk',
      'PATCH https://lights.example.net/hk',
      'DELETE https://lights.example.net/hk',
      'GET https://lights.example.net/hk/',
    ]);
    expect((await send('/api/lights', 'OPTIONS')).status).toBe(404);
    expect(service.seen).toHaveLength(7);
  });

  it('forwards to a root target and to a binding target', async () => {
    const root = await setUp([lights({ target: 'https://lights.example.net/' })]);
    await root.core.request('/api/lights/a/b?x', { headers: cookieHeader(root.alice.token) });
    expect(root.service.seen[0]!.request.url).toBe('https://lights.example.net/a/b?x');

    const bound = upstream((request) => new Response(`bound ${new URL(request.url).pathname}`));
    const binding = await setUp([lights({ target: { binding: 'LIGHTS' } })], undefined, { services: { LIGHTS: { fetch: bound.fetch } } });
    const res = await binding.core.request('/api/lights/state', { headers: cookieHeader(binding.alice.token) });
    expect(await res.text()).toBe('bound /state');
    expect(bound.seen[0]!.request.url).toBe('https://lights.housekey.internal/state');
    expect(binding.service.seen).toHaveLength(0);
  });

  it('reads the target URL from a module secret', async () => {
    const { core, service, alice } = await setUp([lights({ target: { secret: 'LIGHTS_URL' } })], undefined, { secrets: { LIGHTS_URL: 'http://192.168.1.20:8123/api/' } });
    expect((await core.request('/api/lights/x', { headers: cookieHeader(alice.token) })).status).toBe(200);
    expect(service.seen[0]!.request.url).toBe('http://192.168.1.20:8123/api/x');
  });
});

describe('the gate before forwarding', () => {
  it('answers 401 without a session and 403 without a permission, and never calls the service', async () => {
    const { core, service } = await setUp([lights()]);
    expect((await core.request('/api/lights/x')).status).toBe(401);
    const bob = await withPermissions(core, 'Bob', ['notes.read']);
    const res = await core.request('/api/lights/x', { headers: cookieHeader(bob.token) });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden' });
    expect(service.fetch).not.toHaveBeenCalled();
  });

  it('lets any declared permission through by default, or exactly the one given, or anyone signed in', async () => {
    const byDefault = await setUp([lights()]);
    const reader = await withPermissions(byDefault.core, 'Bob', ['lights.read']);
    expect((await byDefault.core.request('/api/lights', { headers: cookieHeader(reader.token) })).status).toBe(200);

    const exact = await setUp([lights({ permission: 'lights.switch' })]);
    const onlyRead = await withPermissions(exact.core, 'Bob', ['lights.read']);
    expect((await exact.core.request('/api/lights', { headers: cookieHeader(onlyRead.token) })).status).toBe(403);
    expect((await exact.core.request('/api/lights', { headers: cookieHeader(exact.alice.token) })).status).toBe(200);

    const open = await setUp([lights({ permissions: [], permission: 'signed-in' })]);
    const anyone = await withPermissions(open.core, 'Bob', []);
    expect((await open.core.request('/api/lights', { headers: cookieHeader(anyone.token) })).status).toBe(200);
  });

  it('refuses a write without the right Origin before forwarding', async () => {
    const { core, service, alice } = await setUp([lights()]);
    const res = await core.request('/api/lights/x', { method: 'POST', headers: { ...cookieHeader(alice.token), Origin: 'https://evil.example' }, body: 'x' });
    expect(res.status).toBe(403);
    expect(service.fetch).not.toHaveBeenCalled();
  });

  it('forwards GET as the viewed person with viewAs, and refuses other methods before forwarding', async () => {
    const { core, service } = await setUp([lights()]);
    const admin = await makeAdmin(core, 'Grandma');
    const bob = await withPermissions(core, 'Bob', ['lights.read']);
    expect((await adminApi(core, admin, 'POST', '/view-as', { personId: bob.personId })).status).toBe(200);
    const asAdmin = (init: RequestInit = {}) => core.request('/api/lights/x', { ...init, headers: { ...cookieHeader(admin.token), Origin: ORIGIN } });
    expect((await asAdmin()).status).toBe(200);
    const claims = decodeClaims(bearer(service.seen[0]!.request));
    expect(claims).toMatchObject({ sub: bob.personId, name: 'Bob', viewAs: true, permissions: ['lights.read'] });
    const post = await asAdmin({ method: 'POST', body: 'x' });
    expect(post.status).toBe(403);
    expect(await post.json()).toEqual({ error: 'view_as_read_only' });
    expect(service.seen).toHaveLength(1);
  });
});

describe('what reaches the service', () => {
  it('forwards only the allowed request headers and the token, never cookies or identity headers', async () => {
    const { core, service, alice } = await setUp([lights()]);
    await core.request('/api/lights/x', {
      method: 'PUT',
      headers: {
        ...cookieHeader(alice.token),
        Origin: ORIGIN,
        Authorization: 'Bearer from-the-browser',
        'Proxy-Authorization': 'Basic eA==',
        'X-Forwarded-For': '192.0.2.1',
        'X-Forwarded-Host': 'evil.example',
        Forwarded: 'for=192.0.2.1',
        'X-Real-IP': '192.0.2.1',
        'CF-Connecting-IP': '192.0.2.1',
        'True-Client-IP': '192.0.2.1',
        'X-HK-Stepup': 'stepup-token',
        'X-HK-Admin-Page': 'nonce',
        'X-User': 'admin',
        'X-Remote-User': 'admin',
        Connection: 'X-Secret',
        'X-Secret': 'hop',
        'Keep-Alive': 'timeout=5',
        TE: 'trailers',
        Upgrade: 'websocket',
        Accept: 'application/json',
        'Accept-Language': 'nl',
        'Content-Type': 'text/plain',
        'If-None-Match': '"v1"',
        'User-Agent': 'TestBrowser/1',
      },
      body: 'x',
    });
    const { request } = service.seen[0]!;
    expect([...request.headers.keys()].sort()).toEqual(['accept', 'accept-language', 'authorization', 'content-type', 'if-none-match', 'user-agent']);
    expect(bearer(request)).not.toBe('from-the-browser');
    expect(bearer(request).split('.')).toHaveLength(3);
  });

  it('signs a short-lived ES256 token for this module that verifies against /api/hk/jwks', async () => {
    const { core, service, alice } = await setUp([lights()]);
    await core.request('/api/lights/x', { headers: cookieHeader(alice.token) });
    const token = bearer(service.seen[0]!.request);
    const header = JSON.parse(atob(token.split('.')[0]!.replace(/-/g, '+').replace(/_/g, '/'))) as Record<string, unknown>;
    const jwks = (await (await core.request('/api/hk/jwks')).json()) as { keys: { kid: string }[] };
    expect(header).toEqual({ alg: 'ES256', typ: 'JWT', kid: jwks.keys[0]!.kid });

    const now = Math.floor(core.clock.now / 1000);
    const claims = await verifyToken(token, { issuer: ORIGIN, audience: 'lights', keys: verifierFor(core), now });
    expect(claims).toEqual({
      iss: ORIGIN,
      sub: alice.personId,
      aud: 'lights',
      name: 'Alice',
      permissions: ['lights.read', 'lights.switch'],
      viewAs: false,
      iat: now,
      exp: now + 60,
      jti: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
    } satisfies HousekeyClaims);
    expect('ip' in claims).toBe(false);

    await expect(verifyToken(token, { issuer: ORIGIN, audience: 'lights', keys: verifierFor(core), now: now + 91 })).rejects.toThrow('expired');
    await expect(verifyToken(token, { issuer: ORIGIN, audience: 'notes', keys: verifierFor(core), now })).rejects.toThrow('wrong audience');
    await expect(verifyToken(token, { issuer: 'https://other.example', audience: 'lights', keys: verifierFor(core), now })).rejects.toThrow('wrong issuer');

    await core.request('/api/lights/x', { headers: cookieHeader(alice.token) });
    expect(decodeClaims(bearer(service.seen[1]!.request)).jti).not.toBe(claims.jti);
  });

  it('puts the client IP in the token only when the module asks for it', async () => {
    const { core, service, alice } = await setUp([lights({ clientIp: true })]);
    await core.request('/api/lights', { headers: cookieHeader(alice.token) }, { clientIp: '198.51.100.4' });
    await core.request('/api/lights', { headers: cookieHeader(alice.token) }, { clientIp: null });
    expect(service.seen.map((s) => decodeClaims(bearer(s.request)).ip)).toEqual(['198.51.100.4', null]);
  });
});

describe('limits and failures', () => {
  it('answers 504 when the service is too slow, without the target or the token in the body', async () => {
    const { core, alice } = await setUp([lights({ timeoutMs: 50 })], () => new Promise<Response>(() => {}));
    const res = await core.request('/api/lights/slow', { headers: cookieHeader(alice.token) });
    expect(res.status).toBe(504);
    expect(await res.json()).toEqual({ error: 'upstream_timeout' });
    expect(logged()).toContain('housekey: module lights: the service did not answer within 50 ms');
  });

  it('answers 502 when the service is unreachable, and logs without the target', async () => {
    const { core, alice } = await setUp([lights({ target: { secret: 'LIGHTS_URL' } })], () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED lights.secret.example:8443'), { code: 'ECONNREFUSED' }) });
    }, { secrets: { LIGHTS_URL: 'https://lights.secret.example:8443/base' } });
    const res = await core.request('/api/lights/x', { headers: cookieHeader(alice.token) });
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'upstream_unavailable' });
    expect(text).not.toContain('secret.example');
    expect(logged()).toContain('could not reach the service: TypeError: fetch failed <- Error: connect ECONNREFUSED [target] (ECONNREFUSED)');
    expect(logged()).not.toContain('lights.secret.example');
  });

  it('keeps the target path out of the log too', async () => {
    const { core, alice } = await setUp([lights({ target: { secret: 'LIGHTS_URL' } })], () => {
      throw new Error('x', { cause: new Error('connect ECONNREFUSED https://lights.example.net/hk/secret-123') });
    }, { secrets: { LIGHTS_URL: 'https://lights.example.net/hk/secret-123' } });
    expect((await core.request('/api/lights', { headers: cookieHeader(alice.token) })).status).toBe(502);
    expect(logged()).toContain('could not reach the service');
    expect(logged()).not.toContain('secret-123');
    expect(logged()).not.toContain('lights.example.net');
  });

  it('strips Set-Cookie and every header outside the list, and adds the API headers', async () => {
    const { core, alice } = await setUp([lights()], () => {
      const headers = new Headers({
        'Content-Type': 'text/html',
        ETag: '"v2"',
        'Last-Modified': 'Tue, 01 Dec 2026 10:00:00 GMT',
        'Retry-After': '5',
        'Content-Disposition': 'attachment; filename="lights.csv"',
        'Set-Cookie2': 'b=2',
        'Clear-Site-Data': '"cookies"',
        'Access-Control-Allow-Origin': '*',
        'Service-Worker-Allowed': '/',
        Refresh: '0; url=https://evil.example',
        Link: '</x>; rel=preload',
        'Alt-Svc': 'h3=":443"',
        'Strict-Transport-Security': 'max-age=0',
        Location: 'https://evil.example',
        'Content-Security-Policy': "default-src *",
        'X-Frame-Options': 'ALLOWALL',
        'Cache-Control': 'public, max-age=86400',
        Vary: 'Accept',
        'X-Powered-By': 'lights',
      });
      headers.append('Set-Cookie', '__Host-hk_session=stolen; Path=/; Secure');
      headers.append('Set-Cookie', 'a=1');
      return new Response('<script>alert(1)</script>', { status: 200, headers });
    });
    const res = await core.request('/api/lights', { headers: cookieHeader(alice.token) });
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toEqual({
      'content-type': 'text/html',
      etag: '"v2"',
      'last-modified': 'Tue, 01 Dec 2026 10:00:00 GMT',
      'retry-after': '5',
      'content-disposition': 'attachment; filename="lights.csv"',
      'cache-control': 'private, no-store',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
      'x-content-type-options': 'nosniff',
      vary: 'Cookie',
    });
  });

  it('passes 304 and error statuses on, but turns redirects and a refused token into 502', async () => {
    let status = 304;
    const { core, alice } = await setUp([lights()], () =>
      new Response(status === 304 ? null : '{"error":"nope"}', { status, headers: { Location: '/elsewhere', 'Content-Type': 'application/json' } }),
    );
    const get = () => core.request('/api/lights', { headers: cookieHeader(alice.token) });
    expect((await get()).status).toBe(304);
    for (status of [404, 409, 500, 503]) {
      const res = await get();
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error: 'nope' });
    }
    for (status of [301, 302, 303, 307, 308, 401, 407]) {
      const res = await get();
      expect(res.status, String(status)).toBe(502);
      expect(res.headers.get('Location')).toBeNull();
      expect(await res.json()).toEqual({ error: 'upstream_unavailable' });
    }
    expect(logged()).toContain('the service answered 302, which is not passed on');
    expect(logged()).toContain('the service answered 401: it refused the token');
  });

  it('refuses a body over the limit with 413 and never forwards it, also without Content-Length', async () => {
    const { core, service, alice } = await setUp([lights({ maxBodyBytes: 10 })]);
    const headers = { ...cookieHeader(alice.token), Origin: ORIGIN };
    const declared = await core.request('/api/lights', { method: 'POST', headers: { ...headers, 'Content-Length': '11' }, body: '01234567890' });
    expect(declared.status).toBe(413);
    expect(await declared.json()).toMatchObject({ error: 'payload_too_large' });
    const chunks = [new TextEncoder().encode('012345'), new TextEncoder().encode('678901')];
    const streamed = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const res = await core.request('/api/lights', { method: 'POST', headers, body: streamed, duplex: 'half' } as RequestInit);
    expect(res.status).toBe(413);
    expect(service.fetch).not.toHaveBeenCalled();
    expect((await core.request('/api/lights', { method: 'POST', headers, body: '0123456789' })).status).toBe(200);
  });

  it('never leaves the target base path', async () => {
    const { core, service, alice } = await setUp([lights()]);
    for (const path of ['/api/lights/%2e%2e/admin', '/api/lights/a/%2E%2E/b', '/api/lights/%2fetc', '/api/lights/a%2Fb', '/api/lights/a%5Cb', '/api/lights/a\\b', '/api/lights//evil.example/x', '/api/lights/./x', '/api/lights/%2e/x', '/api/lights/%00']) {
      const res = await core.request(path, { headers: cookieHeader(alice.token) });
      // A dot segment is resolved before routing, so `/api/lights/%2e%2e/admin` is a framework path.
      expect([200, 403, 404], path).toContain(res.status);
    }
    for (const { request } of service.seen) {
      const url = new URL(request.url);
      expect(url.origin).toBe('https://lights.example.net');
      expect(url.pathname === '/hk' || url.pathname.startsWith('/hk/')).toBe(true);
      expect(url.pathname).not.toMatch(/\.\.|%2f|%5c|\/\//i);
    }
    const base = { origin: 'https://lights.example.net', basePath: '/hk' };
    expect(upstreamUrl(base, '/a/b', '?x=1')?.href).toBe('https://lights.example.net/hk/a/b?x=1');
    expect(upstreamUrl(base, '', '')?.href).toBe('https://lights.example.net/hk');
    for (const rest of ['/..', '/%2e%2e', '/.%2E', '/a/../..', '/%2f', '/%5C', '\\x', '//x', '/a//b', '/%E0%A4%A', 'x', '/%00', '/..;/b', '/..%3B/b', '/%2e%2e;x/b', '/.;/b', '/..%20/b', '/...', '/%252e%252e/x', '/%252F', '/a/..;']) {
      expect(upstreamUrl(base, rest, ''), rest).toBeNull();
    }
    expect(upstreamUrl(base, '/a;v=1/.well-known', '')).not.toBeNull();
    const seenBefore = service.seen.length;
    for (const path of ['/api/lights/..;/admin', '/api/lights/..%3B/admin', '/api/lights/%252e%252e/admin']) {
      expect((await core.request(path, { headers: cookieHeader(alice.token) })).status, path).toBe(404);
    }
    expect(service.seen).toHaveLength(seenBefore);
  });
});

describe('configuration problems', () => {
  it('answers 503 module_unconfigured while the target secret is not set or not a usable URL, after the gate', async () => {
    const unset = await setUp([lights({ target: { secret: 'LIGHTS_URL' } })]);
    expect((await unset.core.request('/api/lights')).status).toBe(401);
    const res = await unset.core.request('/api/lights', { headers: cookieHeader(unset.alice.token) });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'module_unconfigured' });

    errors.mockClear();
    const bad = await setUp([lights({ target: { secret: 'LIGHTS_URL' } })], undefined, { secrets: { LIGHTS_URL: 'http://lights.secret.example' } });
    expect((await bad.core.request('/api/lights', { headers: cookieHeader(bad.alice.token) })).status).toBe(503);
    expect(logged()).toContain('housekey: module "lights" is not configured: the value of LIGHTS_URL must use https:');
    expect(logged()).not.toContain('secret.example');
    expect(bad.service.fetch).not.toHaveBeenCalled();
  });

  it('answers 503 for a binding the Worker does not have', async () => {
    const { core, alice } = await setUp([lights({ target: { binding: 'LIGHTS' } })], undefined, { services: {} });
    expect((await core.request('/api/lights', { headers: cookieHeader(alice.token) })).status).toBe(503);
    expect(logged()).toContain('the Worker has no service binding named LIGHTS');
  });
});

describe('/api/hk/jwks', () => {
  it('publishes the public key only, cacheable, without a session', async () => {
    const { core } = await setUp([lights()]);
    const res = await core.request('/api/hk/jwks');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=300');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    const body = (await res.json()) as { keys: Record<string, unknown>[] };
    expect(body.keys).toHaveLength(1);
    expect(Object.keys(body.keys[0]!).sort()).toEqual(['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y']);
    expect(body.keys[0]).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig' });
    expect(JSON.stringify(body)).not.toContain('"d"');
  });

  it('creates no key while no remote module exists', async () => {
    const core = await makeCore();
    expect(await (await core.request('/api/hk/jwks')).json()).toEqual({ keys: [] });
    expect(await core.svc.db.orm.select().from(hkMeta).where(eq(hkMeta.key, SIGNING_KEY_META)).all()).toEqual([]);
  });

  it('agrees on one key when two instances need it at the same time, and keeps it', async () => {
    const generate = vi.spyOn(crypto.subtle, 'generateKey');
    const first = await makeCore({ modules: [lights()], fetch: upstream().fetch });
    const second = await makeCore({ modules: [lights()], fetch: upstream().fetch, shared: first });
    const [a, b] = await Promise.all([first.request('/api/hk/jwks'), second.request('/api/hk/jwks')]);
    const kidA = ((await a.json()) as { keys: { kid: string }[] }).keys[0]!.kid;
    const kidB = ((await b.json()) as { keys: { kid: string }[] }).keys[0]!.kid;
    expect(kidA).toBe(kidB);
    // Both generated a key; the one stored first won.
    expect(generate).toHaveBeenCalledTimes(2);
    generate.mockRestore();
    const rows = await first.svc.db.orm.select().from(hkMeta).where(eq(hkMeta.key, SIGNING_KEY_META)).all();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.value)).toMatchObject({ kid: kidA, jwk: { kty: 'EC', crv: 'P-256', d: expect.any(String) } });
    const later = await makeCore({ modules: [lights()], fetch: upstream().fetch, shared: first });
    expect(((await (await later.request('/api/hk/jwks')).json()) as { keys: { kid: string }[] }).keys[0]!.kid).toBe(kidA);
  });

  it('never logs a damaged key row', async () => {
    const core = await makeCore({ modules: [lights()], fetch: upstream().fetch });
    await core.svc.db.orm.insert(hkMeta).values({ key: SIGNING_KEY_META, value: '{"d":"SECRETPART' });
    expect((await core.request('/api/hk/jwks')).status).toBe(500);
    expect(logged()).toContain('is not a P-256 key');
    expect(logged()).not.toContain('SECRETPART');
  });

  it('answers 503 setup_required before setup, like the rest of the API', async () => {
    const core = await makeCore({ modules: [lights()], setupComplete: false });
    expect((await core.request('/api/hk/jwks')).status).toBe(503);
  });

  it('is verified strictly by the example verifier', async () => {
    const { core, service, alice } = await setUp([lights()]);
    await core.request('/api/lights', { headers: cookieHeader(alice.token) });
    const token = bearer(service.seen[0]!.request);
    const now = Math.floor(core.clock.now / 1000);
    const [header, payload] = token.split('.') as [string, string, string];
    const forged = `${header}.${payload.slice(0, -2)}${payload.endsWith('A') ? 'B' : 'A'}${payload.slice(-1)}.${token.split('.')[2]}`;
    await expect(verifyToken(forged, { issuer: ORIGIN, audience: 'lights', keys: verifierFor(core), now })).rejects.toBeInstanceOf(TokenError);
  });
});
