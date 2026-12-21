import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { announceSetup } from '@housekey/core';
import { ADMIN_PAGE_HEADER, hkAudit, hkInvite, hkMeta, hkPairCode, hkPasskey, hkPerson, hkPushSubscription, hkRate, hkSession, hkSetup, invites, SETUP_CODE_MIN_LENGTH, TIME_ZONE_META } from '@housekey/core/internal';
import { adminApi, adminHeaders, adminPageNonceFor, makeAdmin, postJson } from '../../testing/src/admin';
import { cookieHeader, joinAs, makeCore, ORIGIN, sessionTokenFrom, type TestCore } from '../../testing/src/helpers';
import { softPasskey, type SoftPasskey } from '../../testing/src/webauthn';

const CONFIGURED = 'correct-horse-battery';

afterEach(() => {
  vi.restoreAllMocks();
});

/** Opens /setup in each core at the same time and returns the generated codes the pages logged. */
async function loggedCodes(...cores: TestCore[]): Promise<string[]> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const responses = await Promise.all(cores.map((core) => core.request('/setup')));
  for (const res of responses) expect(res.status).toBe(200);
  const codes = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('housekey: setup code '));
  log.mockRestore();
  expect(codes).toHaveLength(cores.length);
  return codes.map((line) => line.slice('housekey: setup code '.length));
}

async function loggedCode(core: TestCore): Promise<string> {
  return (await loggedCodes(core))[0]!;
}

async function setupOptions(core: TestCore, code: string, name = 'Alice', ip?: string) {
  const res = await core.request(
    '/api/setup/options',
    { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name }) },
    ip ? { clientIp: ip } : undefined,
  );
  return res;
}

async function runSetup(core: TestCore, code: string, passkey: SoftPasskey, name = 'Alice', headers: Record<string, string> = {}) {
  const started = await setupOptions(core, code, name);
  expect(started.status).toBe(200);
  const { challengeId, options } = (await started.json()) as { challengeId: string; options: { challenge: string; user: { id: string } } };
  return {
    challengeId,
    options,
    complete: () => postJson(core, '/api/setup/complete', { code, name, challengeId, passkeyName: 'Phone', response: null }, headers),
    finish: async (extra: Record<string, unknown> = {}) =>
      postJson(core, '/api/setup/complete', { code, name, challengeId, passkeyName: 'Phone', response: await passkey.register(options), ...extra }, headers),
  };
}

async function people(core: TestCore) {
  return core.svc.db.orm.select().from(hkPerson);
}

describe('setup page and code', () => {
  it('redirects to /setup until setup is complete', async () => {
    const core = await makeCore({ setupComplete: false });
    const res = await core.request('/');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/setup');
  });

  it('logs the same generated code on every visit and in every isolate, and stores no other copy', async () => {
    const first = await makeCore({ setupComplete: false });
    const second = await makeCore({ shared: first });
    const [a, b] = await loggedCodes(first, second);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(b).toBe(a);
    expect(await loggedCode(first)).toBe(a);
    const row = await first.svc.db.orm.select().from(hkSetup).where(eq(hkSetup.id, 1)).get();
    expect(row!.generatedCode).toBe(a!.replace(/-/g, ''));
  });

  it('shows where to find the code and does not log it when SETUP_CODE is configured', async () => {
    const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const page = await (await core.request('/setup')).text();
    expect(log).not.toHaveBeenCalled();
    expect(page).toContain('SETUP_CODE');
    expect(page).not.toContain(CONFIGURED);
  });

  it('points to the dashboard D1 console, the Worker logs and Wrangler when the code is generated', async () => {
    const core = await makeCore({ setupComplete: false });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const page = await (await core.request('/setup')).text();
    const where = page.slice(page.indexOf('<ol class="hk-muted hk-setup-where">'));
    expect(where.indexOf('Storage &amp; databases')).toBeGreaterThan(0);
    expect(where.indexOf('Storage &amp; databases')).toBeLessThan(where.indexOf('Observability'));
    expect(where.indexOf('Observability')).toBeLessThan(where.indexOf('npx wrangler d1 execute'));
    expect(where).toContain('<pre class="hk-code">SELECT generated_code FROM hk_setup</pre>');
    expect(where).toContain('D1 SQL database');
  });

  it('points to the server output and the database file instead when the adapter says so', async () => {
    const core = await makeCore({ setupComplete: false, setupCodeSource: 'server-output' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const page = await (await core.request('/setup')).text();
    const where = page.slice(page.indexOf('<ol class="hk-muted hk-setup-where">'));
    expect(where).toContain('docker compose logs housekey');
    expect(where).toContain('<pre class="hk-code">sqlite3 housekey.db "SELECT generated_code FROM hk_setup"</pre>');
    expect(page).not.toContain('Cloudflare');
    expect(page).not.toContain('wrangler');
  });

  it('has the server output texts in Dutch too', async () => {
    const core = await makeCore({ setupComplete: false, setupCodeSource: 'server-output', locale: 'nl' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const page = await (await core.request('/setup')).text();
    expect(page).toContain('In de uitvoer van deze server');
    expect(page).not.toContain('Cloudflare');
  });

  it('logs the generated code when the adapter announces setup, the same code /setup accepts', async () => {
    const core = await makeCore({ setupComplete: false });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await announceSetup(core.app)).toBe(true);
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('housekey: setup code '));
    log.mockRestore();
    expect(lines).toHaveLength(1);
    expect(await loggedCode(core)).toBe(lines[0]!.slice('housekey: setup code '.length));
  });

  it('never logs a configured code when the adapter announces setup, and reports a finished setup', async () => {
    const configured = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await announceSetup(configured.app)).toBe(true);
    expect(log).not.toHaveBeenCalled();
    const finished = await makeCore();
    expect(await announceSetup(finished.app)).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  it('treats an empty or short SETUP_CODE as unset', async () => {
    for (const setupCode of ['', '   ', 'x'.repeat(SETUP_CODE_MIN_LENGTH - 1)]) {
      const core = await makeCore({ setupComplete: false, setupCode });
      const code = await loggedCode(core);
      expect((await setupOptions(core, setupCode)).status).toBe(403);
      expect((await setupOptions(core, code)).status).toBe(200);
    }
  });

  it('accepts generated codes without dashes, in lower case and with look-alike letters', async () => {
    const core = await makeCore({ setupComplete: false });
    const code = await loggedCode(core);
    const sloppy = code.replace(/-/g, ' ').toLowerCase().replace(/1/g, 'l').replace(/0/g, 'o');
    const res = await postJson(core, '/api/setup/check', { code: sloppy });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ recovery: false, adminName: null });
  });

  it('refuses setup calls without the code or with a wrong one with 403', async () => {
    const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    for (const body of [{}, { code: '' }, { code: 42 }, { code: 'wrong-but-long-enough' }]) {
      const res = await postJson(core, '/api/setup/options', { ...body, name: 'Alice' });
      expect(res.status, JSON.stringify(body)).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'forbidden' });
    }
    const complete = await postJson(core, '/api/setup/complete', { name: 'Alice', challengeId: 'x', response: {} });
    expect(complete.status).toBe(403);
    expect((await postJson(core, '/api/setup/check', { code: CONFIGURED })).status).toBe(200);
  });

  it('limits wrong codes per IP with 429 and Retry-After, without locking out other IPs', async () => {
    const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    for (let i = 0; i < 10; i++) expect((await setupOptions(core, 'wrong-code-attempt', 'A', '198.51.100.1')).status).toBe(403);
    const limited = await setupOptions(core, CONFIGURED, 'A', '198.51.100.1');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await setupOptions(core, CONFIGURED, 'A', '198.51.100.2')).status).toBe(200);
    core.clock.advance(60 * 60_000);
    expect((await setupOptions(core, CONFIGURED, 'A', '198.51.100.1')).status).toBe(200);
  });

  it('never lets a parallel burst past the per-IP limit', async () => {
    const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    const results = await Promise.all(Array.from({ length: 20 }, () => setupOptions(core, 'wrong-code-attempt', 'A', '198.51.100.30')));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 403)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(10);
    const rows = await core.svc.db.orm.select().from(hkRate);
    expect(rows.find((r) => r.key.startsWith('setup:ip:'))?.count).toBe(10);
    expect(rows.find((r) => r.key === 'setup:global')?.count).toBe(10);
  });

  it('never lets a parallel burst from many addresses past the global limit for the chosen code', async () => {
    const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    await core.svc.db.orm.insert(hkRate).values({ key: 'setup:global', windowStart: core.clock.now, count: 95 });
    await Promise.all(Array.from({ length: 20 }, (_, i) => setupOptions(core, 'wrong-code-attempt', 'A', `198.51.101.${i}`)));
    expect((await core.svc.db.orm.select().from(hkRate).where(eq(hkRate.key, 'setup:global')).get())!.count).toBe(100);
    expect((await setupOptions(core, CONFIGURED, 'A', '192.0.2.50')).status).toBe(403);
  });

  it('retires the chosen code at the global threshold and switches to the generated one, still counting per IP', async () => {
    const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    for (let i = 0; i < 110; i++) await setupOptions(core, 'wrong-code-attempt', 'A', `198.51.${Math.floor(i / 5)}.${i % 5}`);
    const global = await core.svc.db.orm.select().from(hkRate).where(eq(hkRate.key, 'setup:global')).get();
    expect(global!.count).toBe(100);

    const fresh = '192.0.2.99';
    expect((await setupOptions(core, CONFIGURED, 'A', fresh)).status).toBe(403);
    const page = await core.request('/setup');
    expect(await page.text()).toContain('the code you chose no longer works');
    const code = await loggedCode(core);
    expect((await setupOptions(core, code, 'A', fresh)).status).toBe(200);

    for (let i = 0; i < 9; i++) expect((await setupOptions(core, 'wrong-code-attempt', 'A', fresh)).status).toBe(403);
    expect((await setupOptions(core, code, 'A', fresh)).status).toBe(429);
    expect((await core.svc.db.orm.select().from(hkRate).where(eq(hkRate.key, 'setup:global')).get())!.count).toBe(100);

    // Retired for good: a new hour doesn't bring the chosen code back.
    core.clock.advance(60 * 60_000);
    expect((await setupOptions(core, CONFIGURED, 'A', '192.0.2.100')).status).toBe(403);
    expect((await setupOptions(core, code, 'A', '192.0.2.100')).status).toBe(200);
    const setup = await core.svc.db.orm.select().from(hkSetup).where(eq(hkSetup.id, 1)).get();
    expect(setup!.configuredRetiredAt).not.toBeNull();
    expect(await (await core.request('/setup')).text()).toContain('the code you chose no longer works');
  });

  it('keeps the chosen code below the global threshold, also in a later hour', async () => {
    const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    for (let i = 0; i < 99; i++) await setupOptions(core, 'wrong-code-attempt', 'A', `198.51.${Math.floor(i / 5)}.${i % 5}`);
    core.clock.advance(60 * 60_000);
    expect((await setupOptions(core, CONFIGURED, 'A', '192.0.2.100')).status).toBe(200);
    expect((await core.svc.db.orm.select().from(hkSetup).where(eq(hkSetup.id, 1)).get())!.configuredRetiredAt).toBeNull();
  });

  it('refuses a retired chosen code and accepts the generated one', async () => {
    const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    await core.svc.db.orm.update(hkSetup).set({ configuredRetiredAt: core.clock.now }).where(eq(hkSetup.id, 1));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect((await setupOptions(core, CONFIGURED, 'A', '192.0.2.7')).status).toBe(403);
    expect((await setupOptions(core, await loggedCode(core), 'A', '192.0.2.7')).status).toBe(200);
  });

  it('says when SETUP_CODE is too short to be used', async () => {
    const short = await makeCore({ setupComplete: false, setupCode: 'abc' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await (await short.request('/setup')).text()).toContain('shorter than 12 characters, so it is ignored');
    const none = await makeCore({ setupComplete: false });
    expect(await (await none.request('/setup')).text()).not.toContain('shorter than 12 characters');
    const good = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    expect(await (await good.request('/setup')).text()).not.toContain('shorter than 12 characters');
  });

  it('never writes the code into logs, rate keys or audit rows', async () => {
    const core = await makeCore({ setupComplete: false });
    const code = await loggedCode(core);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await postJson(core, '/api/setup/check', { code: 'WRONG-CODE-0000' });
    await runSetup(core, code, await softPasskey(ORIGIN)).then((s) => s.finish());
    const dump = JSON.stringify([
      await core.svc.db.orm.select().from(hkRate),
      await core.svc.db.orm.select().from(hkAudit),
      await core.svc.db.orm.select().from(hkSetup),
      errors.mock.calls,
    ]);
    expect(dump).not.toContain(code.replace(/-/g, ''));
    expect(dump).not.toContain('WRONG');
  });
});

describe('setup completion', () => {
  it('creates the admin with a passkey, a session and a live step-up', async () => {
    const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED, assets: { '/admin/index.html': 'admin spa' } });
    const passkey = await softPasskey(ORIGIN);
    const setup = await runSetup(core, CONFIGURED, passkey);
    expect(setup.options.user.id).toBe(btoa(setup.challengeId).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'));
    const res = await setup.finish();
    expect(res.status).toBe(200);
    const { stepupToken } = (await res.json()) as { stepupToken: string };
    const token = sessionTokenFrom(res);
    const [admin] = await people(core);
    expect(admin).toMatchObject({ id: setup.challengeId, name: 'Alice' });
    expect((await core.svc.db.orm.select().from(hkPasskey)).map((p) => p.personId)).toEqual([admin!.id]);
    const session = await core.svc.db.orm.select().from(hkSession).get();
    expect(session).toMatchObject({ personId: admin!.id, createdVia: 'setup' });

    const api = await core.request('/api/admin/state', {
      headers: { ...cookieHeader(token), 'X-HK-Stepup': stepupToken, [ADMIN_PAGE_HEADER]: await adminPageNonceFor(core, token) },
    });
    expect(api.status).toBe(200);
    expect(await api.json()).toMatchObject({ admin: { id: admin!.id, name: 'Alice' } });
    expect((await core.request('/', { headers: cookieHeader(token) })).status).toBe(200);
    expect(await (await core.request('/admin/', { headers: cookieHeader(token) })).text()).toBe('admin spa');
    expect((await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'setup.completed'))).length).toBe(1);
  });

  it('can not run twice: setup routes answer 404 afterwards', async () => {
    const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    expect((await (await runSetup(core, CONFIGURED, await softPasskey(ORIGIN))).finish()).status).toBe(200);
    expect((await core.request('/setup')).status).toBe(404);
    expect((await setupOptions(core, CONFIGURED)).status).toBe(404);
    const other = await makeCore({ shared: core });
    expect((await setupOptions(other, CONFIGURED)).status).toBe(404);
    expect((await core.request('/api/setup/anything', { method: 'POST', headers: { Origin: ORIGIN } })).status).toBe(404);
  });

  it('lets exactly one of two racing completions create the admin', async () => {
    const one = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    const two = await makeCore({ shared: one, setupCode: CONFIGURED });
    const a = await runSetup(one, CONFIGURED, await softPasskey(ORIGIN), 'Alice');
    const b = await runSetup(two, CONFIGURED, await softPasskey(ORIGIN), 'Bob');
    const results = await Promise.all([a.finish(), b.finish()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
    expect((await people(one)).length).toBe(1);
    expect((await one.svc.db.orm.select().from(hkPasskey)).length).toBe(1);
    expect((await one.svc.db.orm.select().from(hkSession)).length).toBe(1);
    expect((await one.svc.db.orm.select().from(hkSetup).get())!.generatedCode).toBeNull();
  });

  it('refuses a registration that fails verification or reuses a challenge', async () => {
    const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    const passkey = await softPasskey(ORIGIN);
    const setup = await runSetup(core, CONFIGURED, passkey);
    const response = await passkey.register(setup.options, { origin: 'https://evil.test' });
    const bad = await postJson(core, '/api/setup/complete', { code: CONFIGURED, name: 'Alice', challengeId: setup.challengeId, response });
    expect(bad.status).toBe(400);
    expect((await setup.finish()).status).toBe(400);
    expect(await people(core)).toEqual([]);
  });

  it('stores the time zone the admin\'s browser reports, and the admin state shows it and where it comes from', async () => {
    const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    const res = await (await runSetup(core, CONFIGURED, await softPasskey(ORIGIN))).finish({ timeZone: 'Europe/Amsterdam' });
    expect(res.status).toBe(200);
    const stored = await core.db.orm.select().from(hkMeta).where(eq(hkMeta.key, TIME_ZONE_META));
    expect(stored).toEqual([{ key: TIME_ZONE_META, value: 'Europe/Amsterdam' }]);
    const token = sessionTokenFrom(res);
    const { stepupToken } = (await res.json()) as { stepupToken: string };
    const headers = { ...cookieHeader(token), 'X-HK-Stepup': stepupToken, [ADMIN_PAGE_HEADER]: await adminPageNonceFor(core, token) };
    const state = (await (await core.request('/api/admin/state', { headers })).json()) as { timeZone: unknown };
    expect(state.timeZone).toEqual({ zone: 'Europe/Amsterdam', source: 'setup' });
  });

  it('completes setup with its session cookie when storing the time zone fails, and logs it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    const setup = await runSetup(core, CONFIGURED, await softPasskey(ORIGIN));
    const run = core.db.orm.run.bind(core.db.orm);
    const text = (query: unknown) =>
      ((query as { queryChunks?: unknown[] }).queryChunks ?? []).map((chunk) => String((chunk as { value?: unknown } | null)?.value ?? '')).join('');
    vi.spyOn(core.db.orm, 'run').mockImplementation(((query: Parameters<typeof run>[0]) =>
      text(query).includes('DO UPDATE SET value = excluded.value') ? Promise.reject(new Error('D1 hiccup')) : run(query)) as typeof run);
    const res = await setup.finish({ timeZone: 'Europe/Amsterdam' });
    expect(res.status).toBe(200);
    expect(sessionTokenFrom(res)).toBeTruthy();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('storing the time zone from setup failed'), expect.anything());
  });

  it('completes setup but stores nothing for a time zone that is not a real one', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const timeZone of ['Mars/Olympus_Mons', 'Europe/Amsterdam; DROP TABLE', 42, '']) {
      const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
      const res = await (await runSetup(core, CONFIGURED, await softPasskey(ORIGIN))).finish({ timeZone });
      expect(res.status).toBe(200);
      expect(await core.db.orm.select().from(hkMeta).where(eq(hkMeta.key, TIME_ZONE_META))).toEqual([]);
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('setup reported a time zone this runtime does not know'));
  });

  it('answers 400 invalid_body for a missing name', async () => {
    const core = await makeCore({ setupComplete: false, setupCode: CONFIGURED });
    const res = await setupOptions(core, CONFIGURED, '   ');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_body' });
  });
});

describe('recovery', () => {
  it('uses a fresh generated code even with SETUP_CODE, attaches to the admin and replaces their sessions and passkeys', async () => {
    const core = await makeCore({ setupCode: CONFIGURED });
    const admin = await makeAdmin(core, 'Alice');
    const invite = await invites.createInvite(core.svc, admin.personId);
    const pair = await core.request('/api/me/pair-code', { method: 'POST', headers: { ...adminHeaders(admin), Origin: ORIGIN } });
    expect(pair.status).toBe(200);
    await core.push.subscribe(admin);
    await core.svc.db.orm.update(hkSetup).set({ completedAt: null }).where(eq(hkSetup.id, 1));
    const reopened = await makeCore({ shared: core, setupCode: CONFIGURED });

    const page = await (await reopened.request('/setup')).text();
    expect(page).toContain('Recover');
    const code = await loggedCode(reopened);
    expect((await postJson(reopened, '/api/setup/check', { code: CONFIGURED })).status).toBe(403);
    const check = await postJson(reopened, '/api/setup/check', { code });
    expect(await check.json()).toEqual({ recovery: true, adminName: 'Alice' });

    const passkey = await softPasskey(ORIGIN);
    const setup = await runSetup(reopened, code, passkey, 'Ignored');
    const res = await setup.finish();
    expect(res.status).toBe(200);
    const { stepupToken } = (await res.json()) as { stepupToken: string };
    const token = sessionTokenFrom(res);

    expect((await people(core)).map((p) => [p.id, p.name])).toEqual([[admin.personId, 'Alice']]);
    expect((await core.svc.db.orm.select().from(hkPasskey)).map((p) => p.id)).toEqual([passkey.id]);
    expect((await reopened.request('/api/me', { headers: cookieHeader(admin.token) })).status).toBe(401);
    const nonce = await adminPageNonceFor(reopened, token);
    expect((await reopened.request('/api/admin/state', { headers: { ...cookieHeader(token), 'X-HK-Stepup': stepupToken, [ADMIN_PAGE_HEADER]: nonce } })).status).toBe(200);
    expect((await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'setup.recovered'))).length).toBe(1);
    expect((await core.svc.db.orm.select().from(hkInvite).where(eq(hkInvite.id, invite.id)).get())!.revokedAt).toBe(core.clock.now);
    const codes = await core.svc.db.orm.select().from(hkPairCode).where(eq(hkPairCode.personId, admin.personId));
    expect(codes).toHaveLength(1);
    expect(codes[0]!.expiresAt).toBe(core.clock.now);
    expect(await core.svc.db.orm.select().from(hkPushSubscription)).toEqual([]);
  });

  it('removes the notifications of the session the recovering device carried', async () => {
    const core = await makeCore();
    await makeAdmin(core, 'Alice');
    const bob = await joinAs(core, 'Bob');
    await core.push.subscribe(bob);
    await core.svc.db.orm.update(hkSetup).set({ completedAt: null }).where(eq(hkSetup.id, 1));
    const reopened = await makeCore({ shared: core });
    const code = await loggedCode(reopened);
    const setup = await runSetup(reopened, code, await softPasskey(ORIGIN), 'Ignored', cookieHeader(bob.token));
    expect((await setup.finish()).status).toBe(200);
    expect(await core.svc.db.orm.select().from(hkPushSubscription)).toEqual([]);
  });

  it('keeps the other people untouched', async () => {
    const core = await makeCore();
    const admin = await makeAdmin(core, 'Alice');
    const res = await adminApi(core, admin, 'POST', '/people', { name: 'Bob' });
    expect(res.status).toBe(201);
    await core.svc.db.orm.update(hkSetup).set({ completedAt: null }).where(eq(hkSetup.id, 1));
    const reopened = await makeCore({ shared: core });
    const code = await loggedCode(reopened);
    expect((await (await runSetup(reopened, code, await softPasskey(ORIGIN))).finish()).status).toBe(200);
    expect((await people(core)).map((p) => p.name).sort()).toEqual(['Alice', 'Bob']);
    const [{ n }] = (await core.svc.db.orm.all(sql`SELECT count(*) AS n FROM hk_person_role`)) as [{ n: number }];
    expect(n).toBe(1);
  });
});
