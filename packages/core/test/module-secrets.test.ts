import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createHousekey, ModuleError, roles, validateModules, type HousekeyModule, type ModuleContext } from '@housekey/core/internal';
import { adminApi, makeAdmin } from '../../testing/src/admin';
import { cookieHeader, joinAs, makeCore, migratedDb, ORIGIN, type TestCore } from '../../testing/src/helpers';

const TOKEN = 'ha-token-7f3a9c1e5b';
const OTHER = 'weather-key-2d8e4b6a';

function light(handler: (c: ModuleContext) => Response | Promise<Response> = (c) => c.json({ secrets: { ...c.secrets } })): HousekeyModule {
  return {
    id: 'light',
    name: 'Light',
    permissions: [{ id: 'light.use', description: 'Switch the lights' }],
    migrations: [],
    secrets: [
      { id: 'LIGHT_HA_TOKEN', description: { en: 'Home Assistant access token', nl: 'Toegangstoken van Home Assistant' } },
      { id: 'LIGHT_HA_URL', description: 'Home Assistant address' },
    ],
    routes(r) {
      r.get('/', { permission: 'light.use' }, handler);
      r.post('/switch', { permission: 'light.use' }, handler);
    },
  };
}

const weather: HousekeyModule = {
  id: 'weather',
  permissions: [],
  migrations: [],
  secrets: [{ id: 'WEATHER_KEY', description: 'API key' }],
  routes(r) {
    r.get('/', { permission: 'signed-in' }, (c) => c.json({ secrets: { ...c.secrets } }));
  },
};

const plain: HousekeyModule = {
  id: 'plain',
  permissions: [],
  migrations: [],
  routes(r) {
    r.get('/', { permission: 'signed-in' }, (c) => c.json({ secrets: { ...c.secrets }, clientIp: c.clientIp }));
  },
};

const allSet = { LIGHT_HA_TOKEN: TOKEN, LIGHT_HA_URL: 'http://ha.local:8123', WEATHER_KEY: OTHER, SETUP_CODE: 'SETUPCODE12345678', LIGHT_UNDECLARED: 'nope' };

let errors: MockInstance<typeof console.error>;

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  errors.mockRestore();
});

function logged(): string {
  return errors.mock.calls.map((args) => args.map((a) => (a instanceof Error ? `${a.stack} ${String(a.cause)}` : String(a))).join(' ')).join('\n');
}

async function withLightUser(core: TestCore): Promise<string> {
  const alice = await joinAs(core, 'Alice');
  const role = await roles.createRole(core.svc, { name: 'lights', permissions: ['light.use'] });
  await roles.assignRole(core.svc, alice.personId, role.id);
  return alice.token;
}

describe('module secret declarations', () => {
  const problems = (modules: HousekeyModule[]): string[] => {
    try {
      validateModules(modules);
      return [];
    } catch (err) {
      expect(err).toBeInstanceOf(ModuleError);
      return (err as ModuleError).problems;
    }
  };
  const withSecrets = (id: string, secrets: unknown): HousekeyModule => ({ ...plain, id, secrets: secrets as HousekeyModule['secrets'] });

  it('accepts upper-case ids that start with the module id', () => {
    expect(problems([light(), weather, plain])).toEqual([]);
    expect(problems([withSecrets('ha2', [{ id: 'HA2_TOKEN_2', description: 'x' }])])).toEqual([]);
  });

  it('rejects lower-case ids, a wrong or bare prefix, duplicates and missing descriptions', () => {
    const cases: [unknown, RegExp][] = [
      [[{ id: 'light_ha_token', description: 'x' }], /upper-case letters/],
      [[{ id: 'LIGHT-HA', description: 'x' }], /upper-case letters/],
      [[{ id: 'HA_TOKEN', description: 'x' }], /must start with "LIGHT_"/],
      [[{ id: 'LIGHTHA_TOKEN', description: 'x' }], /must start with "LIGHT_"/],
      [[{ id: 'LIGHT_', description: 'x' }], /followed by a name/],
      [[{ id: 'LIGHT_A', description: 'x' }, { id: 'LIGHT_A', description: 'y' }], /declared twice/],
      [[{ id: 'LIGHT_A' }], /needs a description/],
      [[{ id: 'LIGHT_A', description: ' ' }], /needs a description/],
      [[{ id: 'LIGHT_A', description: { nl: 'alleen Nederlands' } }], /needs a description/],
      [[{ id: 42, description: 'x' }], /upper-case letters/],
      ['LIGHT_A', /secrets must be a list/],
      [['LIGHT_TOKEN'], /each secret must be \{ id, description \}/],
    ];
    for (const [secrets, message] of cases) {
      const found = problems([withSecrets('light', secrets)]);
      expect(found, JSON.stringify(secrets)).toHaveLength(1);
      expect(found[0], JSON.stringify(secrets)).toMatch(message);
    }
  });

  it('rejects names the framework, its adapters or Node.js use, even when the module id matches', () => {
    for (const [module, id] of [
      ['public', 'PUBLIC_ORIGIN'],
      ['database', 'DATABASE_PATH'],
      ['trusted', 'TRUSTED_PROXIES'],
      ['housekey', 'HOUSEKEY_INSECURE_LOCAL'],
      ['housekey', 'HOUSEKEY_TOKEN'],
      ['assets', 'ASSETS_DIR'],
      ['node', 'NODE_ENV'],
      ['node', 'NODE_OPTIONS'],
    ]) {
      const found = problems([withSecrets(module!, [{ id, description: 'x' }])]);
      const expected =
        module === 'housekey' || module === 'node'
          ? `module "${module}": module id "${module}" can't declare secrets: ${module.toUpperCase()}_ names are reserved; rename the module`
          : `module "${module}": secret "${id}" is a name the framework or Node.js uses; choose another`;
      expect(found, id).toEqual([expected]);
    }
  });

  it('never lets two modules declare the same secret', () => {
    const found = problems([light(), withSecrets('lamp', [{ id: 'LIGHT_HA_TOKEN', description: 'x' }])]);
    expect(found).toEqual(['module "lamp": secret "LIGHT_HA_TOKEN" must start with "LAMP_" followed by a name']);
  });

  it('does not put secret values in validation errors', async () => {
    const broken = { ...light(), permissions: [{ id: 'other.use', description: 'x' }] };
    let message = '';
    try {
      createHousekey({ db: await migratedDb(), assets: { fetch: async () => new Response(null) }, modules: [broken], config: { secrets: (id) => (allSet as Record<string, string>)[id] } });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('invalid module configuration');
    expect(message).not.toContain(TOKEN);
  });
});

describe('module secrets at runtime', () => {
  it('gives a handler its own secrets only, frozen, with values exactly as set', async () => {
    const seen: ModuleContext[] = [];
    const core = await makeCore({
      modules: [light((c) => (seen.push(c), c.json({ secrets: { ...c.secrets } }))), weather, plain],
      secrets: { ...allSet, LIGHT_HA_URL: ' http://ha.local:8123 ' },
    });
    const token = await withLightUser(core);
    const res = await core.request('/api/light', { headers: cookieHeader(token) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ secrets: { LIGHT_HA_TOKEN: TOKEN, LIGHT_HA_URL: ' http://ha.local:8123 ' } });

    const c = seen[0]!;
    expect(Object.isFrozen(c.secrets)).toBe(true);
    expect(() => {
      (c.secrets as Record<string, string>).LIGHT_HA_TOKEN = 'changed';
    }).toThrow(TypeError);
    expect(() => {
      (c.secrets as Record<string, string>).WEATHER_KEY = OTHER;
    }).toThrow(TypeError);
    expect(c.secrets.LIGHT_HA_TOKEN).toBe(TOKEN);

    expect(await (await core.request('/api/weather', { headers: cookieHeader(token) })).json()).toEqual({ secrets: { WEATHER_KEY: OTHER } });
    expect(await (await core.request('/api/plain', { headers: cookieHeader(token) })).json()).toMatchObject({ secrets: {} });
    expect(errors).not.toHaveBeenCalled();
  });

  it('reads each declared secret once, when the core is created', async () => {
    const source = vi.fn((id: string) => (allSet as Record<string, string>)[id]);
    const db = await migratedDb();
    const app = createHousekey({ db, assets: { fetch: async () => new Response(null, { status: 404 }) }, modules: [light(), weather, plain], config: { secrets: source } });
    expect(source.mock.calls.map(([id]) => id).sort()).toEqual(['LIGHT_HA_TOKEN', 'LIGHT_HA_URL', 'WEATHER_KEY']);
    await app.fetch(new Request(`${ORIGIN}/api/weather`), { platform: { clientIp: null, waitUntil: () => {} } });
    expect(source).toHaveBeenCalledTimes(3);
  });

  it('answers 503 module_unconfigured for every route of a module with a missing secret, after the session and permission checks', async () => {
    const handler = vi.fn((c: ModuleContext) => c.json({}));
    const core = await makeCore({ modules: [light(handler), weather, plain], secrets: { LIGHT_HA_URL: 'http://ha.local:8123', WEATHER_KEY: OTHER } });
    const token = await withLightUser(core);
    const bob = await joinAs(core, 'Bob');

    expect((await core.request('/api/light')).status).toBe(401);
    expect((await core.request('/api/light', { headers: cookieHeader(bob.token) })).status).toBe(403);

    for (const [method, path] of [
      ['GET', '/api/light'],
      ['HEAD', '/api/light'],
      ['POST', '/api/light/switch'],
    ] as const) {
      const res = await core.request(path, { method, headers: { ...cookieHeader(token), Origin: ORIGIN } });
      expect(res.status, `${method} ${path}`).toBe(503);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      if (method !== 'HEAD') {
        const body = await res.text();
        expect(JSON.parse(body)).toEqual({ error: 'module_unconfigured' });
        expect(body).not.toContain('LIGHT_HA_TOKEN');
      }
    }
    expect(handler).not.toHaveBeenCalled();
    expect((await core.request('/api/weather', { headers: cookieHeader(token) })).status).toBe(200);
    expect((await core.request('/api/plain', { headers: cookieHeader(token) })).status).toBe(200);

    expect(errors).toHaveBeenCalledTimes(1);
    expect(logged()).toBe('housekey: module "light" is not configured: secret LIGHT_HA_TOKEN is not set (or empty), so its routes answer 503 module_unconfigured; set it as a Worker secret or environment variable and restart or redeploy (the admin section lists them under House settings)');
    expect(logged()).not.toContain('http://ha.local:8123');
  });

  it('counts an empty or whitespace-only value as not set, and names every missing secret in one line', async () => {
    const core = await makeCore({ modules: [light(), weather], secrets: { LIGHT_HA_TOKEN: '', LIGHT_HA_URL: ' \n', WEATHER_KEY: OTHER } });
    const token = await withLightUser(core);
    expect((await core.request('/api/light', { headers: cookieHeader(token) })).status).toBe(503);
    expect((await core.request('/api/weather', { headers: cookieHeader(token) })).status).toBe(200);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(logged()).toContain('module "light" is not configured: secrets LIGHT_HA_TOKEN, LIGHT_HA_URL are not set (or empty)');
  });

  it('keeps secret values out of a 500 response and out of the log when a handler throws with one', async () => {
    const thrower = light((c) => {
      throw new Error(`Home Assistant refused token ${c.secrets.LIGHT_HA_TOKEN}`, { cause: `token=${c.secrets.LIGHT_HA_TOKEN}` });
    });
    const core = await makeCore({ modules: [thrower], secrets: allSet });
    const token = await withLightUser(core);
    const res = await core.request('/api/light', { headers: cookieHeader(token) });
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ error: 'internal' });
    expect(body).not.toContain(TOKEN);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(logged()).toContain('housekey: module light: GET / failed');
    expect(logged()).toContain('Home Assistant refused token [redacted]');
    expect(logged()).not.toContain(TOKEN);

    errors.mockClear();
    const objectThrower = light((c) => {
      throw { status: 401, request: { headers: { Authorization: `Bearer ${c.secrets.LIGHT_HA_TOKEN}` } } };
    });
    const objectCore = await makeCore({ modules: [objectThrower], secrets: allSet, shared: core });
    expect((await objectCore.request('/api/light', { headers: cookieHeader(token) })).status).toBe(500);
    expect(logged()).toContain('Bearer [redacted]');
    expect(logged()).not.toContain(TOKEN);

    errors.mockClear();
    const rejects = light((c) => {
      c.waitUntil(Promise.reject(new Error(`late failure with ${c.secrets.LIGHT_HA_TOKEN}`)));
      return c.json({});
    });
    const waited: Promise<unknown>[] = [];
    const app = createHousekey({ db: core.svc.db, clock: core.clock, assets: { fetch: async () => new Response(null) }, modules: [rejects], config: { secrets: (id) => (allSet as Record<string, string>)[id] } });
    const ok = await app.fetch(new Request(`${ORIGIN}/api/light`, { headers: cookieHeader(token) }), { platform: { clientIp: null, waitUntil: (p) => void waited.push(p) } });
    expect(ok.status).toBe(200);
    await Promise.all(waited);
    expect(logged()).toContain('housekey: module light: background task failed');
    expect(logged()).toContain('late failure with [redacted]');
    expect(logged()).not.toContain(TOKEN);
  });

  it('also redacts values JSON-escaped, trimmed, or inside a longer secret, longest first', async () => {
    const quoted = 'ab"c\\d-9e1f';
    const quotedCore = await makeCore({
      modules: [light((c) => { throw { detail: { token: c.secrets.LIGHT_HA_TOKEN } }; })],
      secrets: { LIGHT_HA_TOKEN: quoted, LIGHT_HA_URL: 'https://ha.example.com' },
    });
    const token = await withLightUser(quotedCore);
    expect((await quotedCore.request('/api/light', { headers: cookieHeader(token) })).status).toBe(500);
    expect(logged()).toContain('[redacted]');
    expect(logged()).not.toContain(quoted);
    expect(logged()).not.toContain(JSON.stringify(quoted).slice(1, -1));

    errors.mockClear();
    const nested = await makeCore({
      modules: [light((c) => { throw new Error(`cannot reach ${c.secrets.LIGHT_HA_URL}`); })],
      secrets: { LIGHT_HA_TOKEN: 'tok123456', LIGHT_HA_URL: 'https://ha.example.com/tok123456' },
      shared: quotedCore,
    });
    expect((await nested.request('/api/light', { headers: cookieHeader(token) })).status).toBe(500);
    expect(logged()).not.toContain('ha.example.com');
    expect(logged()).not.toContain('tok123456');

    errors.mockClear();
    const trimmed = await makeCore({
      modules: [light((c) => { throw new Error(`refused ${c.secrets.LIGHT_HA_TOKEN!.trim()}`); })],
      secrets: { LIGHT_HA_TOKEN: 'tok-with-newline-77\n', LIGHT_HA_URL: 'https://ha.example.com' },
      shared: quotedCore,
    });
    expect((await trimmed.request('/api/light', { headers: cookieHeader(token) })).status).toBe(500);
    expect(logged()).toContain('refused [redacted]');
    expect(logged()).not.toContain('tok-with-newline-77');
  });

  it('still answers readJson() errors with their own status', async () => {
    const core = await makeCore({ modules: [light(async (c) => c.json(await c.readJson()))], secrets: allSet });
    const token = await withLightUser(core);
    const res = await core.request('/api/light/switch', { method: 'POST', headers: { ...cookieHeader(token), Origin: ORIGIN, 'Content-Type': 'application/json' }, body: '{' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_body' });
  });

  it('shows the admin which secrets are set, never their values, and keeps them out of /api/me', async () => {
    const core = await makeCore({ modules: [light(), weather, plain], secrets: { LIGHT_HA_TOKEN: TOKEN, LIGHT_HA_URL: '', WEATHER_KEY: OTHER } });
    const admin = await makeAdmin(core, 'Admin');
    const res = await adminApi(core, admin, 'GET', '/state');
    const text = await res.text();
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(OTHER);
    const state = JSON.parse(text) as { modules: { id: string; secrets: unknown }[] };
    expect(state.modules.map((m) => [m.id, m.secrets])).toEqual([
      [
        'light',
        [
          { id: 'LIGHT_HA_TOKEN', description: 'Home Assistant access token', set: true, optional: false, tooShort: false },
          { id: 'LIGHT_HA_URL', description: 'Home Assistant address', set: false, optional: false, tooShort: false },
        ],
      ],
      ['weather', [{ id: 'WEATHER_KEY', description: 'API key', set: true, optional: false, tooShort: false }]],
      ['plain', []],
    ]);

    const me = await core.request('/api/me', { headers: cookieHeader(admin.token) });
    expect(me.status).toBe(200);
    const meText = await me.text();
    expect(meText).not.toContain(TOKEN);
    expect(meText).not.toContain('LIGHT_HA_TOKEN');

    const nl = await makeCore({ modules: [light()], locale: 'nl' });
    const nlAdmin = await makeAdmin(nl, 'Beheerder');
    const nlState = (await (await adminApi(nl, nlAdmin, 'GET', '/state')).json()) as { modules: { secrets: { description: string; set: boolean }[] }[] };
    expect(nlState.modules[0]!.secrets.map((s) => [s.description, s.set])).toEqual([
      ['Toegangstoken van Home Assistant', false],
      ['Home Assistant address', false],
    ]);
  });
});

describe('client IP in the module context', () => {
  it('is the address the adapter passes, or null when unknown', async () => {
    const core = await makeCore({ modules: [plain] });
    const alice = await joinAs(core, 'Alice');
    const ip = async (clientIp: string | null | undefined) =>
      ((await (await core.request('/api/plain', { headers: cookieHeader(alice.token) }, clientIp === undefined ? undefined : { clientIp })).json()) as { clientIp: unknown }).clientIp;
    expect(await ip(undefined)).toBe('203.0.113.7');
    expect(await ip('2001:db8:1:2::42')).toBe('2001:db8:1:2::42');
    expect(await ip(null)).toBeNull();
  });
});
