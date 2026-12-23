import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi, type MockInstance } from 'vitest';
import {
  defineModule,
  hkRate,
  ModuleError,
  remoteModule,
  secretsEqual,
  validateModules,
  type HousekeyModule,
  type RouteOptions,
} from '@housekey/core/internal';
import { adminApi, makeAdmin } from '../../testing/src/admin';
import { callSecretRoute, cookieHeader, joinAs, makeCore, ORIGIN } from '../../testing/src/helpers';

const NOTIFY = 'n0t1fy-7f3a9c1e5b2d4f6a8c0e1b3d5f7a9c2e';
const TOKEN = 'ha-token-2d8e4b6a';

function doorbell(handler?: (body: unknown) => void): HousekeyModule {
  return defineModule({
    id: 'doorbell',
    permissions: [{ id: 'doorbell.see', description: 'See who rang' }],
    migrations: [],
    secrets: [
      { id: 'DOORBELL_TOKEN', description: 'Token for the doorbell service' },
      { id: 'DOORBELL_NOTIFY', description: 'Any long random value the doorbell sends', optional: true },
    ],
    live: { topics: [{ id: 'doorbell.rings', permission: 'doorbell.see' }] },
    routes(r) {
      r.post('/ring', { secret: 'DOORBELL_NOTIFY' }, async (c) => {
        const body = await c.readJson<{ who?: string }>();
        handler?.(body);
        c.publish('doorbell.rings', { who: body.who ?? null });
        return c.json({ ok: true, hasPerson: 'person' in c, secrets: Object.keys(c.secrets).sort(), clientIp: c.clientIp });
      });
      r.get('/ring/:id', { secret: 'DOORBELL_NOTIFY' }, (c) => c.json({ id: c.params.id }));
      r.post('/fail', { secret: 'DOORBELL_NOTIFY' }, (c) => {
        throw new Error(`refused ${c.secrets.DOORBELL_NOTIFY}`);
      });
      r.get('/', { permission: 'doorbell.see' }, (c) => c.json({ person: c.person.name }));
    },
  });
}

const allSet = { DOORBELL_TOKEN: TOKEN, DOORBELL_NOTIFY: NOTIFY };

let errors: MockInstance<typeof console.error>;
let logs: MockInstance<typeof console.log>;

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  logs = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function logged(spy: MockInstance<(...args: unknown[]) => void>): string {
  return spy.mock.calls.map((args) => args.map((a) => (a instanceof Error ? `${a.stack}` : String(a))).join(' ')).join('\n');
}

describe('constant-time secret comparison', () => {
  it('signs both values with HMAC and compares the digests', async () => {
    const sign = vi.spyOn(crypto.subtle, 'sign');
    expect(await secretsEqual(NOTIFY, NOTIFY)).toBe(true);
    expect(sign).toHaveBeenCalledTimes(2);
    expect(sign.mock.calls.every(([algorithm]) => algorithm === 'HMAC')).toBe(true);
    expect(await secretsEqual(`${NOTIFY}x`, NOTIFY)).toBe(false);
    expect(await secretsEqual(NOTIFY.slice(0, -1), NOTIFY)).toBe(false);
    expect(await secretsEqual('', NOTIFY)).toBe(false);
    expect(await secretsEqual(NOTIFY.toUpperCase(), NOTIFY)).toBe(false);
    expect(await secretsEqual('é', 'é')).toBe(true);
    expect(sign).toHaveBeenCalledTimes(12);
  });
});

describe('routes guarded by a secret', () => {
  it('answers with the right bearer value, 401 without one or with a wrong one', async () => {
    const core = await makeCore({ modules: [doorbell()], secrets: allSet });
    const ok = await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: { who: 'Bob' } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, hasPerson: false, secrets: ['DOORBELL_NOTIFY', 'DOORBELL_TOKEN'], clientIp: '203.0.113.7' });
    expect(ok.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(ok.headers.get('Cache-Control')).toBe('private, no-store');

    for (const bearer of [undefined, 'wrong', `${NOTIFY}x`, NOTIFY.slice(1), TOKEN]) {
      const res = await callSecretRoute(core, '/api/doorbell/ring', { ...(bearer === undefined ? {} : { bearer }), json: {} });
      expect(res.status, String(bearer)).toBe(401);
      expect(await res.json()).toMatchObject({ error: 'unauthenticated' });
      expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
    }
    const otherScheme = await callSecretRoute(core, '/api/doorbell/ring', { headers: { Authorization: `Basic ${NOTIFY}` }, json: {} });
    expect(otherScheme.status).toBe(401);
    const lowerCase = await callSecretRoute(core, '/api/doorbell/ring', { headers: { Authorization: `bearer ${NOTIFY}` }, json: {} });
    expect(lowerCase.status).toBe(200);
    const get = await callSecretRoute(core, '/api/doorbell/ring/42/', { method: 'GET', bearer: NOTIFY });
    expect(await get.json()).toEqual({ id: '42' });
    const head = await callSecretRoute(core, '/api/doorbell/ring/42', { method: 'HEAD', bearer: NOTIFY });
    expect(head.status).toBe(200);
  });

  it('answers 429 after 10 wrong values from one address in 10 minutes, even for the right value, and not to other addresses', async () => {
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const core = await makeCore({ modules: [doorbell()], secrets: allSet });
    for (let i = 0; i < 10; i++) {
      expect((await callSecretRoute(core, '/api/doorbell/ring', { bearer: `guess-${i}`, json: {}, clientIp: '198.51.100.1' })).status).toBe(401);
    }
    const limited = await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: {}, clientIp: '198.51.100.1' });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'rate_limited', message: 'Too many wrong values from this address; try again after Retry-After seconds' });
    expect(logged(warns)).toMatch(/module "doorbell": an address sent 10 wrong values for secret DOORBELL_NOTIFY, so the routes it guards refuse that address until \d{4}-\d\d-\d\dT/);
    expect(logged(warns).match(/an address sent/g)).toHaveLength(1);
    const retryAfter = Number(limited.headers.get('Retry-After'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(600);
    // Another route guarded by the same secret shares the count: guesses can't be spread over routes.
    expect((await callSecretRoute(core, '/api/doorbell/ring/1', { method: 'GET', bearer: NOTIFY, clientIp: '198.51.100.1' })).status).toBe(429);

    expect((await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: {}, clientIp: '198.51.100.2' })).status).toBe(200);
    expect((await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: {}, clientIp: '2001:db8::1' })).status).toBe(200);

    core.clock.advance(10 * 60_000);
    expect((await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: {}, clientIp: '198.51.100.1' })).status).toBe(200);
    const keys = (await core.db.orm.select().from(hkRate)).map((row) => row.key);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^secret-route:doorbell\/DOORBELL_NOTIFY:[0-9a-f]{32}$/);
    expect(keys.join()).not.toContain('198.51.100.1');
    expect(keys.join()).not.toContain(NOTIFY);
  });

  it('does not count a request without a bearer value: it is no guess at the secret', async () => {
    const core = await makeCore({ modules: [doorbell()], secrets: allSet });
    for (let i = 0; i < 15; i++) expect((await callSecretRoute(core, '/api/doorbell/ring', { json: {}, clientIp: null })).status).toBe(401);
    expect(await core.db.orm.select().from(hkRate)).toEqual([]);
    expect((await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: {}, clientIp: null })).status).toBe(200);
  });

  it('counts wrong values per secret, so a caller with an old value of one secret does not lock out another', async () => {
    const hooks = defineModule({
      id: 'hooks',
      permissions: [],
      migrations: [],
      secrets: [
        { id: 'HOOKS_SHORTCUT', description: 'Sent by the phone shortcut' },
        { id: 'HOOKS_NOTIFY', description: 'Sent by the home automation' },
      ],
      routes(r) {
        r.post('/shortcut', { secret: 'HOOKS_SHORTCUT' }, (c) => c.json({ ok: true }));
        r.post('/notify', { secret: 'HOOKS_NOTIFY' }, (c) => c.json({ ok: true }));
      },
    });
    const core = await makeCore({ modules: [hooks], secrets: { HOOKS_SHORTCUT: NOTIFY, HOOKS_NOTIFY: `${NOTIFY}-other` } });
    for (let i = 0; i < 11; i++) await callSecretRoute(core, '/api/hooks/shortcut', { bearer: 'an-old-value', json: {}, clientIp: '198.51.100.1' });
    expect((await callSecretRoute(core, '/api/hooks/shortcut', { bearer: NOTIFY, json: {}, clientIp: '198.51.100.1' })).status).toBe(429);
    expect((await callSecretRoute(core, '/api/hooks/notify', { bearer: `${NOTIFY}-other`, json: {}, clientIp: '198.51.100.1' })).status).toBe(200);
  });

  it('logs a refused call at most once a minute per route, and never the value sent', async () => {
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const core = await makeCore({ modules: [doorbell()], secrets: allSet });
    await callSecretRoute(core, '/api/doorbell/ring', { json: {} });
    await callSecretRoute(core, '/api/doorbell/ring', { bearer: 'a-wrong-value', json: {} });
    expect(warns).toHaveBeenCalledTimes(1);
    expect(logged(warns)).toContain('POST /api/doorbell/ring refused: no Authorization: Bearer header');
    core.clock.advance(60_000);
    await callSecretRoute(core, '/api/doorbell/ring', { bearer: 'a-wrong-value', json: {} });
    expect(warns).toHaveBeenCalledTimes(2);
    expect(logged(warns)).toContain('POST /api/doorbell/ring refused: wrong value');
    expect(logged(warns)).not.toContain('a-wrong-value');
  });

  it('compares against the value without surrounding whitespace, and applies the length rule to that', async () => {
    const padded = await makeCore({ modules: [doorbell()], secrets: { ...allSet, DOORBELL_NOTIFY: ` ${NOTIFY}\n` } });
    expect((await callSecretRoute(padded, '/api/doorbell/ring', { bearer: NOTIFY, json: {} })).status).toBe(200);
    const short = await makeCore({ modules: [doorbell()], secrets: { ...allSet, DOORBELL_NOTIFY: `${'a'.repeat(31)}   ` } });
    expect((await callSecretRoute(short, '/api/doorbell/ring', { bearer: 'a'.repeat(31), json: {} })).status).toBe(503);
  });

  it('counts a successful call as no failure and writes nothing for it', async () => {
    const core = await makeCore({ modules: [doorbell()], secrets: allSet });
    for (let i = 0; i < 20; i++) expect((await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: {} })).status).toBe(200);
    expect(await core.db.orm.select().from(hkRate)).toEqual([]);
  });

  it('treats a value under 32 characters as not set: 503 module_unconfigured and a log line saying why', async () => {
    const core = await makeCore({ modules: [doorbell()], secrets: { ...allSet, DOORBELL_NOTIFY: 'short-but-not-empty' } });
    const res = await callSecretRoute(core, '/api/doorbell/ring', { bearer: 'short-but-not-empty', json: {} });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'module_unconfigured' });
    expect(logged(errors)).toContain('secret DOORBELL_NOTIFY is shorter than 32 characters, so it counts as not set');
    expect(logged(errors)).not.toContain('short-but-not-empty');
    expect(logged(logs)).not.toContain('DOORBELL_NOTIFY is not set');
    const alice = await joinAs(core, 'Alice', { permissions: ['doorbell.see'] });
    expect((await core.request('/api/doorbell', { headers: cookieHeader(alice.token) })).status).toBe(200);
    const admin = await makeAdmin(core);
    const state = (await (await adminApi(core, admin, 'GET', '/state')).json()) as { modules: { id: string; secrets: unknown[] }[] };
    expect(state.modules.find((m) => m.id === 'doorbell')!.secrets).toContainEqual({
      id: 'DOORBELL_NOTIFY',
      description: 'Any long random value the doorbell sends',
      set: false,
      optional: true,
      tooShort: true,
    });
  });

  it('applies the length rule only to secrets that guard a route', async () => {
    const core = await makeCore({ modules: [doorbell()], secrets: { ...allSet, DOORBELL_TOKEN: 'short' } });
    expect((await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: {} })).status).toBe(200);
  });

  it('needs no cookie, and a cookie does not help', async () => {
    const core = await makeCore({ modules: [doorbell()], secrets: allSet });
    const alice = await joinAs(core, 'Alice', { permissions: ['doorbell.see'] });
    const withCookie = await callSecretRoute(core, '/api/doorbell/ring', { headers: { ...cookieHeader(alice.token), Origin: ORIGIN }, json: {} });
    expect(withCookie.status).toBe(401);
    expect(withCookie.headers.get('Set-Cookie')).toBeNull();
    const noCookie = await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: {} });
    expect(noCookie.status).toBe(200);
    expect(noCookie.headers.get('Set-Cookie')).toBeNull();
  });

  it('accepts a POST from another origin or none, which other module routes refuse', async () => {
    const core = await makeCore({ modules: [doorbell()], secrets: allSet });
    for (const origin of ['https://evil.example', 'null']) {
      expect((await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: {}, headers: { Origin: origin } })).status).toBe(200);
    }
    const alice = await joinAs(core, 'Alice', { permissions: ['doorbell.see'] });
    const crossSite = await core.request('/api/doorbell', { method: 'POST', headers: { ...cookieHeader(alice.token), Origin: 'https://evil.example' } });
    expect(crossSite.status).toBe(403);
    expect(await crossSite.json()).toMatchObject({ error: 'bad_origin' });
    // An unknown path under the module, or a method the secret route doesn't have, keeps the Origin check.
    expect((await core.request('/api/doorbell/ring', { method: 'PUT', headers: { Origin: 'https://evil.example' } })).status).toBe(403);
    expect((await core.request('/api/doorbell/other', { method: 'POST', headers: { Origin: 'https://evil.example' } })).status).toBe(403);
    expect((await core.request('/api/doorbell/ring', { method: 'OPTIONS' })).status).toBe(403);
  });

  it('is not read-only during view-as: it never looks at the session', async () => {
    const core = await makeCore({ modules: [doorbell()], secrets: allSet });
    const admin = await makeAdmin(core);
    const bob = await joinAs(core, 'Bob');
    expect((await adminApi(core, admin, 'POST', '/view-as', { personId: bob.personId })).status).toBe(200);
    const res = await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: {}, headers: cookieHeader(admin.token) });
    expect(res.status).toBe(200);
  });

  it('keeps the setup gate, body limits and error handling of every module route', async () => {
    const fresh = await makeCore({ modules: [doorbell()], secrets: allSet, setupComplete: false });
    const gated = await callSecretRoute(fresh, '/api/doorbell/ring', { bearer: NOTIFY, json: {} });
    expect(gated.status).toBe(503);
    expect(await gated.json()).toMatchObject({ error: 'setup_required' });

    const core = await makeCore({ modules: [doorbell()], secrets: allSet });
    const big = await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: { who: 'x'.repeat(70_000) } });
    expect(big.status).toBe(413);
    const text = await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, headers: { 'Content-Type': 'text/plain' }, json: {} });
    expect(text.status).toBe(415);
    const failed = await callSecretRoute(core, '/api/doorbell/fail', { bearer: NOTIFY });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: 'internal' });
    expect(logged(errors)).toContain('refused [redacted]');
    expect(logged(errors)).not.toContain(NOTIFY);
  });

  it('publishes to everyone subscribed who holds the topic permission', async () => {
    const core = await makeCore({ modules: [doorbell()], secrets: allSet });
    const alice = await joinAs(core, 'Alice', { permissions: ['doorbell.see'] });
    const socket = await core.live.connect(alice);
    socket.subscribe('doorbell.rings');
    await socket.waitFor((frame) => typeof frame === 'object' && 'reset' in frame);
    expect((await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: { who: 'Grandma' } })).status).toBe(200);
    expect(core.published).toEqual([{ topic: 'doorbell.rings', data: { who: 'Grandma' } }]);
    await socket.waitFor((frame) => typeof frame === 'object' && 'data' in frame);
    expect(socket.frames).toContainEqual({ topic: 'doorbell.rings', data: { who: 'Grandma' } });
    core.live.close();
  });
});

describe('optional secrets', () => {
  it('answers 503 only on the routes an optional secret guards while it is not set; the module works otherwise', async () => {
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const core = await makeCore({ modules: [doorbell()], secrets: { DOORBELL_TOKEN: TOKEN } });
    expect(warns).not.toHaveBeenCalled();
    const res = await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: {} });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'module_unconfigured' });
    const alice = await joinAs(core, 'Alice', { permissions: ['doorbell.see'] });
    const page = await core.request('/api/doorbell', { headers: cookieHeader(alice.token) });
    expect(page.status).toBe(200);
    expect(logged(logs)).toBe('');
    expect(logged(errors)).toBe('');
    warns.mockRestore();
  });

  it('logs an optional secret that is not set on the first request it turns away, once per secret', async () => {
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const core = await makeCore({ modules: [doorbell()], secrets: { DOORBELL_TOKEN: TOKEN } });
    expect(warns).not.toHaveBeenCalled();
    expect((await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: {} })).status).toBe(503);
    expect((await callSecretRoute(core, '/api/doorbell/ring', { json: {} })).status).toBe(503);
    expect((await core.request('/api/doorbell/ring/7')).status).toBe(503);
    expect(warns.mock.calls.map((args) => args.join(' '))).toEqual([
      'housekey: module "doorbell": POST /api/doorbell/ring answered 503 module_unconfigured: optional secret DOORBELL_NOTIFY is not set, and the routes it guards answer 503 until it is (the admin section lists it under House settings)',
    ]);
    expect(logged(logs)).toBe('');
    warns.mockRestore();
  });

  it('logs nothing for an optional secret that guards no route', async () => {
    const weather = defineModule({
      id: 'weather',
      permissions: [{ id: 'weather.see', description: 'See the weather' }],
      migrations: [],
      secrets: [{ id: 'WEATHER_KEY', description: 'Key for more detailed forecasts', optional: true }],
      routes(r) {
        r.get('/', { permission: 'weather.see' }, (c) => c.json({ detailed: c.secrets.WEATHER_KEY !== undefined }));
      },
    });
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const core = await makeCore({ modules: [weather] });
    const alice = await joinAs(core, 'Alice', { permissions: ['weather.see'] });
    expect(await (await core.request('/api/weather', { headers: cookieHeader(alice.token) })).json()).toEqual({ detailed: false });
    expect(logged(logs)).toBe('');
    expect(logged(errors)).toBe('');
    expect(warns).not.toHaveBeenCalled();
    warns.mockRestore();
  });

  it('logs a too-short required secret once, as too short, and the module as not configured', async () => {
    const required = defineModule({
      id: 'gate',
      permissions: [],
      migrations: [],
      secrets: [{ id: 'GATE_SECRET', description: 'Sent by the gate' }],
      routes(r) {
        r.post('/open', { secret: 'GATE_SECRET' }, (c) => c.json({ ok: true }));
      },
    });
    const core = await makeCore({ modules: [required], secrets: { GATE_SECRET: 'too-short' } });
    expect(logged(errors)).toContain('secret GATE_SECRET is shorter than 32 characters');
    expect(logged(errors)).toContain('module "gate" is not configured until the secrets above are long enough');
    expect(logged(errors)).not.toContain('is not set (or empty)');
    expect((await callSecretRoute(core, '/api/gate/open', { bearer: 'too-short', json: {} })).status).toBe(503);
  });

  it('keeps the whole module at 503 while a required secret is missing, secret routes included', async () => {
    const core = await makeCore({ modules: [doorbell()], secrets: { DOORBELL_NOTIFY: NOTIFY } });
    expect((await callSecretRoute(core, '/api/doorbell/ring', { bearer: NOTIFY, json: {} })).status).toBe(503);
    const alice = await joinAs(core, 'Alice', { permissions: ['doorbell.see'] });
    expect((await core.request('/api/doorbell', { headers: cookieHeader(alice.token) })).status).toBe(503);
  });

  it('shows the admin "not set (optional)" through the optional flag', async () => {
    const core = await makeCore({ modules: [doorbell()], secrets: { DOORBELL_TOKEN: TOKEN } });
    const admin = await makeAdmin(core);
    const state = (await (await adminApi(core, admin, 'GET', '/state')).json()) as { modules: { id: string; secrets: unknown[] }[] };
    expect(state.modules.find((m) => m.id === 'doorbell')!.secrets).toEqual([
      { id: 'DOORBELL_TOKEN', description: 'Token for the doorbell service', set: true, optional: false, tooShort: false },
      { id: 'DOORBELL_NOTIFY', description: 'Any long random value the doorbell sends', set: false, optional: true, tooShort: false },
    ]);
  });

  it('types an optional secret as string | undefined and a required one as string', () => {
    defineModule({
      id: 'typed',
      permissions: [],
      migrations: [],
      secrets: [
        { id: 'TYPED_TOKEN', description: 'x' },
        { id: 'TYPED_HOOK', description: 'y', optional: true },
      ],
      routes(r) {
        r.post('/hook', { secret: 'TYPED_HOOK' }, (c) => {
          expectTypeOf(c.secrets.TYPED_TOKEN).toEqualTypeOf<string>();
          expectTypeOf(c.secrets.TYPED_HOOK).toEqualTypeOf<string | undefined>();
          // @ts-expect-error a secret route has no person
          void c.person;
          return c.json({});
        });
        r.get('/', { permission: 'signed-in' }, (c) => c.json({ name: c.person.name }));
        // @ts-expect-error a secret the module doesn't declare
        r.post('/other', { secret: 'TYPED_OTHER' }, (c) => c.json({}));
        // @ts-expect-error a route needs a permission or a secret, not both
        r.post('/both', { permission: 'signed-in', secret: 'TYPED_HOOK' }, (c) => c.json({}));
      },
      jobs: [
        {
          id: 'refresh',
          every: 5,
          run: async (ctx) => {
            expectTypeOf(ctx.secrets.TYPED_TOKEN).toEqualTypeOf<string>();
            expectTypeOf(ctx.secrets.TYPED_HOOK).toEqualTypeOf<string | undefined>();
          },
        },
      ],
    });
    expectTypeOf<RouteOptions>().toEqualTypeOf<{ permission: string; secret?: never } | { secret: string; permission?: never }>();
  });
});

describe('secret route declarations', () => {
  const base = { id: 'hook', permissions: [], migrations: [], secrets: [{ id: 'HOOK_SECRET', description: 'x' }] };

  it('refuses a secret the module does not declare, both or neither guard, and a bad optional flag', () => {
    const bad: HousekeyModule = {
      ...base,
      secrets: [{ id: 'HOOK_SECRET', description: 'x', optional: 'yes' as unknown as boolean }],
      routes(r) {
        r.post('/a', { secret: 'HOOK_OTHER' }, (c) => c.json({}));
        r.post('/b', { permission: 'signed-in', secret: 'HOOK_SECRET' } as never, (c) => c.json({}));
        r.post('/c', {} as never, (c) => c.json({}));
      },
    };
    let error: unknown;
    try {
      validateModules([bad]);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ModuleError);
    expect((error as ModuleError).problems).toEqual([
      'module "hook": secret "HOOK_SECRET": optional must be true or false',
      'module "hook": route POST /a: secret "HOOK_OTHER" is not one of the module\'s secrets',
      'module "hook": route POST /b: give exactly one of { permission } (people who are signed in) or { secret } (another system with a secret)',
      'module "hook": route POST /c: give exactly one of { permission } (people who are signed in) or { secret } (another system with a secret)',
    ]);
  });

  it('stops the instance at startup for an unknown secret in route options', async () => {
    const module: HousekeyModule = { ...base, routes: (r) => r.post('/x', { secret: 'HOOK_MISSING' }, (c) => c.json({})) };
    await expect(makeCore({ modules: [module] })).rejects.toThrow(/secret "HOOK_MISSING" is not one of the module's secrets/);
  });

  it('refuses optional secrets and jobs on a remote module', () => {
    const remote = remoteModule({
      id: 'faraway',
      permission: 'signed-in',
      target: { secret: 'FARAWAY_URL' },
      secrets: [{ id: 'FARAWAY_URL', description: 'Where', optional: true }],
    });
    const withJobs = { ...remote, jobs: [{ id: 'x', every: 1, run: async () => {} }] };
    expect(() => validateModules([withJobs])).toThrow(/a remote module has no jobs[\s\S]*target secret can't be optional/);
  });
});
