import { beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, isNull } from 'drizzle-orm';
import {
  ADMIN_PAGE_HEADER,
  hkAudit,
  hkChallenge,
  hkPasskey,
  hkPerson,
  hkPersonRole,
  hkPushSubscription,
  hkRate,
  hkSession,
  hkSetup,
  instanceKey,
  SESSION_COOKIE,
  sha256Hex,
  signin,
  viewAs,
} from '@housekey/core/internal';
import { adminApi, adminPageNonceFor, makeAdmin, postJson, registerPasskey, stepUp, type TestAdmin } from '../../testing/src/admin';
import { cookieHeader, joinAs, makeCore, ORIGIN, sessionTokenFrom, type TestCore } from '../../testing/src/helpers';
import { softPasskey, type SoftPasskey } from '../../testing/src/webauthn';

type Options = { challenge: string; [key: string]: unknown };

let core: TestCore;
let admin: TestAdmin;

beforeEach(async () => {
  core = await makeCore({ assets: { '/admin/index.html': '<!doctype html><meta name="hk-admin-page" content=""><title>admin spa</title>' } });
  admin = await makeAdmin(core, 'Alice');
});

async function begin(target: TestCore = core, ip?: string, headers: Record<string, string> = {}) {
  const res = await target.request(
    '/api/hk/signin/options',
    { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...headers }, body: '{}' },
    ip ? { clientIp: ip } : undefined,
  );
  return { res, body: res.status === 200 ? ((await res.json()) as { challengeId: string; options: Options }) : null };
}

function verify(challengeId: unknown, response: unknown, headers: Record<string, string> = {}, target: TestCore = core) {
  return postJson(target, '/api/hk/signin/verify', { challengeId, response }, headers);
}

/** The whole sign-in as the page's script runs it; returns the verify response. */
async function signIn(passkey: SoftPasskey, overrides: Parameters<SoftPasskey['assert']>[1] = {}, headers: Record<string, string> = {}, target: TestCore = core) {
  const { body } = await begin(target, undefined, headers);
  expect(body).not.toBeNull();
  return verify(body!.challengeId, await passkey.assert(body!.options, overrides), headers, target);
}

async function expectRefused(res: Response) {
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({ error: 'forbidden', reason: 'passkey_refused', message: "That passkey can't sign in here" });
}

async function liveSessions(personId: string) {
  return core.svc.db.orm.select().from(hkSession).where(and(eq(hkSession.personId, personId), isNull(hkSession.revokedAt)));
}

describe('admin passkey sign-in', () => {
  it('creates a new admin device and session, audited, and the admin section asks for its own confirmation', async () => {
    const before = (await liveSessions(admin.personId)).length;
    const res = await signIn(admin.passkey, {}, { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36' });
    expect(res.status).toBe(200);
    const cookie = res.headers.get('Set-Cookie')!;
    expect(cookie).toMatch(new RegExp(`^${SESSION_COOKIE}=[A-Za-z0-9_-]{43}; Max-Age=34560000; Path=/; HttpOnly; Secure; SameSite=Lax$`));
    expect(res.headers.get('Clear-Site-Data')).toBeNull();
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual({});
    const token = sessionTokenFrom(res);

    const session = (await core.svc.db.orm.select().from(hkSession).where(eq(hkSession.tokenHash, await sha256Hex(token))).get())!;
    expect(session).toMatchObject({
      personId: admin.personId,
      createdVia: 'passkey',
      createdAt: core.clock.now,
      expiresAt: core.clock.now + 400 * 24 * 60 * 60 * 1000,
      viewAsPersonId: null,
      label: null,
      stepupTokenHash: null,
      stepupStartedAt: null,
      stepupUntil: null,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36',
    });
    expect((await liveSessions(admin.personId)).length).toBe(before + 1);

    const passkey = (await core.svc.db.orm.select().from(hkPasskey).where(eq(hkPasskey.id, admin.passkey.id)).get())!;
    expect(passkey.counter).toBe(admin.passkey.counter);
    expect(passkey.lastUsedAt).toBe(core.clock.now);

    const audit = await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'passkey.signin'));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorPersonId: admin.personId, target: session.id });
    expect(JSON.parse(audit[0]!.detail)).toEqual({ passkeyId: admin.passkey.id });
    expect(audit[0]!.detail).not.toContain(token);

    const page = await core.request('/admin/', { headers: cookieHeader(token) });
    expect(await page.text()).toContain('admin spa');
    const nonce = await adminPageNonceFor(core, token);
    const state = await core.request('/api/admin/state', { headers: { ...cookieHeader(token), [ADMIN_PAGE_HEADER]: nonce } });
    expect(state.status).toBe(403);
    expect(((await state.json()) as { error: string }).error).toBe('stepup_required');
    const stepupToken = await stepUp(core, token, admin.passkey);
    const signedIn = { ...admin, token, stepup: stepupToken, nonce };
    const devices = await adminApi(core, signedIn, 'GET', '/sessions');
    expect(devices.status).toBe(200);
    const list = ((await devices.json()) as { sessions: { id: string; createdVia: string }[] }).sessions;
    expect(list.find((s) => s.id === session.id)?.createdVia).toBe('passkey');
    const log = ((await (await adminApi(core, signedIn, 'GET', '/audit')).json()) as { entries: { action: string; targetDevice: unknown }[] }).entries;
    expect(log.find((e) => e.action === 'passkey.signin')?.targetDevice).toMatchObject({ personName: 'Alice' });
    expect((await core.request('/api/admin/state', { headers: { ...cookieHeader(token), 'X-HK-Stepup': stepupToken, [ADMIN_PAGE_HEADER]: nonce } })).status).toBe(200);
  });

  it('answers the same options to everyone, whether or not anyone could sign in', async () => {
    const shape = async (target: TestCore) => {
      const { body } = await begin(target, '198.51.100.1');
      expect(body).not.toBeNull();
      expect(body!.challengeId).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(body!.options.challenge).toBe(body!.challengeId);
      return { ...body!.options, challenge: 'x' };
    };
    const withAdmin = await shape(core);
    expect(withAdmin).toEqual({ rpId: 'hk.test', challenge: 'x', timeout: 120000, userVerification: 'required' });
    expect(JSON.stringify(withAdmin)).not.toContain(admin.passkey.id);

    await core.svc.db.orm.update(hkPerson).set({ disabledAt: core.clock.now }).where(eq(hkPerson.id, admin.personId));
    expect(await shape(core)).toEqual(withAdmin);
    await core.svc.db.orm.delete(hkPasskey);
    expect(await shape(core)).toEqual(withAdmin);
    expect(await shape(await makeCore())).toEqual(withAdmin);
  });

  it('refuses a passkey of someone without admin, also one who held admin before', async () => {
    const bob = await joinAs(core, 'Bob');
    const bobKey = await registerPasskey(core, bob.personId);
    await expectRefused(await signIn(bobKey));
    expect(await liveSessions(bob.personId)).toHaveLength(1);

    await core.svc.db.orm.delete(hkPersonRole).where(eq(hkPersonRole.personId, admin.personId));
    const sessions = (await liveSessions(admin.personId)).length;
    await expectRefused(await signIn(admin.passkey));
    expect(await liveSessions(admin.personId)).toHaveLength(sessions);
    expect(await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'passkey.signin'))).toEqual([]);
  });

  it('refuses a disabled admin', async () => {
    await core.svc.db.orm.update(hkPerson).set({ disabledAt: core.clock.now }).where(eq(hkPerson.id, admin.personId));
    await expectRefused(await signIn(admin.passkey));
  });

  it('refuses while setup is open, also in an isolate that saw it complete before', async () => {
    expect((await begin()).res.status).toBe(200);
    await core.svc.db.orm.update(hkSetup).set({ completedAt: null }).where(eq(hkSetup.id, 1));
    await expectRefused(await signIn(admin.passkey));
    expect(await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'passkey.signin'))).toEqual([]);

    // Each new core empties the shared test database, so this one comes last.
    const fresh = await makeCore({ setupComplete: false });
    expect((await begin(fresh)).res.status).toBe(503);
    expect((await verify('x', {}, {}, fresh)).status).toBe(503);
  });

  it('refuses an assertion without user verification, from another origin or for another site', async () => {
    await expectRefused(await signIn(admin.passkey, { userVerified: false }));
    await expectRefused(await signIn(admin.passkey, { origin: 'https://evil.test' }));
    const elsewhere = await softPasskey('https://other.test');
    elsewhere.id = admin.passkey.id;
    await expectRefused(await signIn(elsewhere));
    await expectRefused(await signIn(admin.passkey, { userHandle: 'c29tZW9uZS1lbHNl' }));
    expect((await signIn(admin.passkey, { userHandle: null })).status).toBe(200);
  });

  it('refuses a malformed or unknown response with the same answer', async () => {
    for (const response of [null, {}, 'x', { id: 'unknown', response: {} }, { id: 'A'.repeat(2000) }]) {
      const { body } = await begin();
      await expectRefused(await verify(body!.challengeId, response));
    }
    const stranger = await softPasskey(ORIGIN);
    await expectRefused(await signIn(stranger));
  });

  it('works once per challenge, also with the same assertion sent five times at once, and only for five minutes', async () => {
    const expired = { error: 'invalid_body', reason: 'expired', message: 'The sign-in request expired; try again' };
    const { body } = await begin();
    const response = await admin.passkey.assert(body!.options);
    expect((await verify(body!.challengeId, response)).status).toBe(200);
    const replay = await verify(body!.challengeId, response);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual(expired);
    expect(await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'passkey.signin'))).toHaveLength(1);

    const sessions = (await liveSessions(admin.personId)).length;
    const racing = await begin();
    const assertion = await admin.passkey.assert(racing.body!.options);
    const answers = await Promise.all(Array.from({ length: 5 }, () => verify(racing.body!.challengeId, assertion)));
    // The losers read as used (400), or as refused (403) when the winner's counter update came first.
    expect(answers.filter((r) => r.status === 200)).toHaveLength(1);
    expect(answers.every((r) => [200, 400, 403].includes(r.status))).toBe(true);
    expect(await liveSessions(admin.personId)).toHaveLength(sessions + 1);

    // A refusal uses nothing up, and every reason for it is checked again on the next try.
    const refused = await begin();
    await expectRefused(await verify(refused.body!.challengeId, await admin.passkey.assert(refused.body!.options, { userVerified: false })));
    expect((await verify(refused.body!.challengeId, await admin.passkey.assert(refused.body!.options))).status).toBe(200);

    const late = await begin();
    core.clock.advance(5 * 60_000);
    expect(await (await verify(late.body!.challengeId, await admin.passkey.assert(late.body!.options))).json()).toEqual(expired);
    expect(await (await verify('unknown', await admin.passkey.assert(late.body!.options))).json()).toEqual(expired);
  });

  it('refuses a challenge that was changed, made for another host name or by another instance', async () => {
    const { body } = await begin();
    const decode = (id: string) => atob(id.replace(/-/g, '+').replace(/_/g, '/'));
    const encode = (text: string) => btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const [nonce, expiry, mac] = decode(body!.challengeId).split('.') as [string, string, string];
    const flip = (s: string) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
    for (const forged of [
      encode(`${flip(nonce)}.${expiry}.${mac}`),
      encode(`${nonce}.${Number(expiry) + 60_000}.${mac}`),
      encode(`${nonce}.${expiry}.${flip(mac)}`),
      encode(`${nonce}.${expiry}`),
      'not base64 !',
      'x'.repeat(300),
    ]) {
      const res = await verify(forged, await admin.passkey.assert({ challenge: forged }));
      expect(res.status, forged).toBe(400);
    }

    const other = await signin.beginPasskeySignIn(core.svc, instanceKey(core.svc), { id: 'other.test', origin: 'https://other.test' });
    expect((await verify(other.challengeId, await admin.passkey.assert(other.options))).status).toBe(400);

    const started = await postJson(core, '/api/admin/stepup/options', {}, { ...cookieHeader(admin.token), [ADMIN_PAGE_HEADER]: admin.nonce });
    const stepup = (await started.json()) as { challengeId: string; options: Options };
    expect((await verify(stepup.challengeId, await admin.passkey.assert(stepup.options))).status).toBe(400);
    expect((await verify(stepup.options.challenge, await admin.passkey.assert(stepup.options))).status).toBe(400);
  });

  it('writes nothing for options or a refusal, so it needs no rate limit', async () => {
    const snapshot = async () => ({
      challenges: await core.svc.db.orm.select().from(hkChallenge),
      rates: await core.svc.db.orm.select().from(hkRate),
      sessions: await core.svc.db.orm.select().from(hkSession),
      audit: await core.svc.db.orm.select().from(hkAudit),
    });
    const before = await snapshot();
    for (let i = 0; i < 200; i++) expect((await begin(core, `198.51.100.${i % 250}`)).res.status).toBe(200);
    const { body } = await begin();
    await expectRefused(await verify(body!.challengeId, await (await softPasskey(ORIGIN)).assert(body!.options)));
    await expectRefused(await verify(body!.challengeId, await admin.passkey.assert(body!.options, { userVerified: false })));
    expect(await snapshot()).toEqual(before);
  });

  it('asks for a JSON body, like the other framework APIs', async () => {
    expect((await core.request('/api/hk/signin/options', { method: 'POST', headers: { Origin: ORIGIN } })).status).toBe(415);
    expect((await core.request('/api/hk/signin/options', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'text/plain' }, body: '{}' })).status).toBe(415);
  });

  it('only works with the new passkey after recovery', async () => {
    await core.svc.db.orm.update(hkSetup).set({ completedAt: null }).where(eq(hkSetup.id, 1));
    const reopened = await makeCore({ shared: core });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await reopened.request('/setup');
    const code = String(log.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith('housekey: setup code '))).slice('housekey: setup code '.length);
    log.mockRestore();
    expect((await begin(reopened)).res.status).toBe(503);
    await expectRefused(await signIn(admin.passkey));

    const fresh = await softPasskey(ORIGIN);
    const started = await postJson(reopened, '/api/setup/options', { code });
    const { challengeId, options } = (await started.json()) as { challengeId: string; options: Options & { user: { id: string } } };
    expect((await postJson(reopened, '/api/setup/complete', { code, challengeId, response: await fresh.register(options) })).status).toBe(200);

    await expectRefused(await signIn(admin.passkey, {}, {}, reopened));
    expect((await signIn(fresh, {}, {}, reopened)).status).toBe(200);
  });

  it('starts clean: no view-as, and the session the device had ends', async () => {
    const bob = await joinAs(core, 'Bob');
    await viewAs.startViewAs(core.svc, (await liveSessions(admin.personId))[0]! as never, bob.personId);
    await core.push.subscribe(bob);

    const res = await signIn(admin.passkey, {}, cookieHeader(bob.token));
    expect(res.status).toBe(200);
    expect(res.headers.get('Clear-Site-Data')).toBe('"cache", "storage"');
    expect(res.headers.get('Set-Cookie')).toMatch(new RegExp(`^${SESSION_COOKIE}=`));
    expect(res.headers.getSetCookie()).toHaveLength(1);
    const token = sessionTokenFrom(res);
    const session = (await core.svc.db.orm.select().from(hkSession).where(eq(hkSession.tokenHash, await sha256Hex(token))).get())!;
    expect(session.viewAsPersonId).toBeNull();
    expect(await liveSessions(bob.personId)).toEqual([]);
    expect(await core.svc.db.orm.select().from(hkPushSubscription)).toEqual([]);
    const audit = (await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'passkey.signin')).get())!;
    expect(JSON.parse(audit.detail)).toMatchObject({ replacedSessionId: expect.any(String) });
    expect((await core.request('/api/me', { headers: cookieHeader(token) })).status).toBe(200);
    expect(((await (await core.request('/api/me', { headers: cookieHeader(token) })).json()) as { viewAs: unknown }).viewAs).toBeNull();
  });

  it('is refused from a tab that views as someone, which stays read-only', async () => {
    const bob = await joinAs(core, 'Bob');
    const [session] = await liveSessions(admin.personId);
    await viewAs.startViewAs(core.svc, session as never, bob.personId);
    const res = await core.request('/api/hk/signin/options', { method: 'POST', headers: { Origin: ORIGIN, ...cookieHeader(admin.token) } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('view_as_read_only');
  });

  it('needs a same-origin request', async () => {
    expect((await core.request('/api/hk/signin/options', { method: 'POST' })).status).toBe(403);
    expect((await core.request('/api/hk/signin/options', { method: 'POST', headers: { Origin: 'https://evil.test' } })).status).toBe(403);
    expect((await core.request('/api/hk/signin/options')).status).toBe(404);
  });
});

describe('the sign-in page', () => {
  it('explains passkey sign-in and what someone who is not the admin should do, in en and nl', async () => {
    const res = await core.request('/admin/');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    expect(res.headers.get('Content-Security-Policy')).toContain("script-src 'self'");
    const body = await res.text();
    expect(body).toContain('<button id="hk-signin-button" type="button" class="hk-button">Sign in with your passkey</button>');
    expect(body).toContain('Not the admin? Open the invite link you received');
    expect(body).toContain('data-msg-refused="That passkey can’t sign in here."');
    expect(body).not.toContain('signed in as');

    const bob = await joinAs(core, 'Bob');
    const signedIn = await (await core.request('/admin/', { headers: cookieHeader(bob.token) })).text();
    expect(signedIn).toContain('This device is signed in as Bob.');
    expect(signedIn).toContain('<a href="/">Not the admin? Back to the app</a>');
    expect(signedIn).not.toContain('Open the invite link');

    const dutch = await makeCore({ locale: 'nl' });
    const nl = await (await dutch.request('/admin/')).text();
    expect(nl).toContain('>Log in met je passkey</button>');
    expect(nl).toContain('data-msg-refused="Met deze passkey kun je hier niet inloggen."');
    expect(nl).toContain('Niet de beheerder? Open de uitnodigingslink');
    expect(nl).toContain('data-msg-cancelled="Er is geen passkey gebruikt.');
  });

  it('escapes the name of the person the device is signed in as', async () => {
    const eve = await joinAs(core, '<b>Eve</b>');
    const body = await (await core.request('/admin/', { headers: cookieHeader(eve.token) })).text();
    expect(body).toContain('&lt;b&gt;Eve&lt;/b&gt;');
    expect(body).not.toContain('<b>Eve</b>');
  });
});
