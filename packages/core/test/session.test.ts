import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { DAY_MS, hkPerson, hkSession, invites, people, permissions, roles, sessions } from '@housekey/core/internal';
import { apps } from '../../../test/generated/registry';
import { cookieHeader, joinAs, makeCore, ORIGIN, postJoin, type TestCore } from '../../testing/src/helpers';

const hello = apps.find((a) => a.id === 'hello')!;

let core: TestCore;

beforeEach(async () => {
  core = await makeCore();
});

function me(token: string) {
  return core.request('/api/me', { headers: cookieHeader(token) });
}

async function sessionRow(personId: string) {
  return core.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, personId)).get();
}

describe('GET /api/me', () => {
  it('returns the signed-in person', async () => {
    const { personId, token } = await joinAs(core, 'Grandma');
    const res = await me(token);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    expect(await res.json()).toEqual({
      person: { id: personId, name: 'Grandma' },
      permissions: [],
      settings: {},
      app: null,
      locale: 'en',
      viewAs: null,
    });
  });

  it('returns settings and effective permissions (roles ∪ allow − deny)', async () => {
    const { personId, token } = await joinAs(core, 'Bob');
    const family = await roles.createRole(core.svc, { name: 'family', permissions: ['notes.read', 'notes.write', 'photos.view'] });
    const kids = await roles.createRole(core.svc, { name: 'kids', permissions: ['games.play', 'notes.read'] });
    await roles.assignRole(core.svc, personId, family.id);
    await roles.assignRole(core.svc, personId, kids.id);
    await permissions.setPermissionOverride(core.svc, personId, 'calendar.view', 'allow');
    await permissions.setPermissionOverride(core.svc, personId, 'notes.write', 'deny');
    await permissions.setPermissionOverride(core.svc, personId, 'games.play', 'allow');
    await permissions.setPermissionOverride(core.svc, personId, 'games.play', 'deny');
    await people.setPersonSettings(core.svc, personId, { fontSize: 'large' });
    const body = (await (await me(token)).json()) as { permissions: string[]; settings: unknown };
    expect(body.permissions).toEqual(['calendar.view', 'notes.read', 'photos.view']);
    expect(body.settings).toEqual({ fontSize: 'large' });
    expect(await permissions.getEffectivePermissions(core.svc, personId)).toEqual(body.permissions);
  });

  it('answers 401 unauthenticated without a cookie or with an unknown token', async () => {
    const none = await core.request('/api/me');
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ error: 'unauthenticated' });
    const unknown = await me('Z'.repeat(43));
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: 'unauthenticated' });
    const garbage = await core.request('/api/me', { headers: { Cookie: '__Host-hk_session=<script>' } });
    expect(await garbage.json()).toEqual({ error: 'unauthenticated' });
  });

  it('answers 401 revoked for a revoked session', async () => {
    const { personId, token } = await joinAs(core, 'Alice');
    const session = await sessionRow(personId);
    await sessions.revokeSession(core.svc, session!.id, { audit: true });
    const res = await me(token);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'revoked' });
  });

  it('answers 401 revoked for a disabled person', async () => {
    const { personId, token } = await joinAs(core, 'Alice');
    await core.svc.db.orm.update(hkPerson).set({ disabledAt: core.clock.now }).where(eq(hkPerson.id, personId));
    const res = await me(token);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'revoked' });
  });

  it('disablePerson revokes all sessions', async () => {
    const { personId, token } = await joinAs(core, 'Alice');
    await people.disablePerson(core.svc, personId);
    expect((await sessionRow(personId))?.revokedAt).toBe(core.clock.now);
    expect(await (await me(token)).json()).toEqual({ error: 'revoked' });
  });

  it('answers 401 revoked for an expired session', async () => {
    const { token } = await joinAs(core, 'Alice');
    core.clock.advance(400 * DAY_MS);
    const res = await me(token);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'revoked' });
  });
});

describe('sliding renewal', () => {
  it('writes and re-sends the cookie at most once per 24 hours', async () => {
    const { personId, token } = await joinAs(core, 'Alice');
    const created = (await sessionRow(personId))!;

    core.clock.advance(DAY_MS - 1);
    const early = await me(token);
    expect(early.status).toBe(200);
    expect(early.headers.get('Set-Cookie')).toBeNull();
    expect((await sessionRow(personId))!.lastSeenAt).toBe(created.lastSeenAt);

    core.clock.advance(1);
    const due = await me(token);
    expect(due.status).toBe(200);
    expect(due.headers.get('Set-Cookie')).toBe(`__Host-hk_session=${token}; Max-Age=34560000; Path=/; HttpOnly; Secure; SameSite=Lax`);
    const renewed = (await sessionRow(personId))!;
    expect(renewed.lastSeenAt).toBe(core.clock.now);
    expect(renewed.expiresAt).toBe(core.clock.now + 400 * DAY_MS);

    core.clock.advance(60_000);
    const again = await me(token);
    expect(again.headers.get('Set-Cookie')).toBeNull();
    expect((await sessionRow(personId))!.lastSeenAt).toBe(renewed.lastSeenAt);
  });

  it('keeps a session in use alive beyond 400 days', async () => {
    const { token } = await joinAs(core, 'Alice');
    for (let i = 0; i < 3; i++) {
      core.clock.advance(300 * DAY_MS);
      expect((await me(token)).status).toBe(200);
    }
  });

  it('renews on page requests too', async () => {
    const { token } = await joinAs(core, 'Alice');
    core.clock.advance(2 * DAY_MS);
    const res = await core.request('/', { headers: cookieHeader(token) });
    expect(res.status).toBe(200);
    expect(res.headers.get('Set-Cookie')).toContain(`__Host-hk_session=${token}`);
  });
});

describe('POST /api/me/signout', () => {
  it('revokes the session and clears the cookie, leaving app data to the page', async () => {
    const { token } = await joinAs(core, 'Alice');
    const res = await core.request('/api/me/signout', { method: 'POST', headers: { ...cookieHeader(token), Origin: ORIGIN } });
    expect(res.status).toBe(204);
    expect(res.headers.get('Clear-Site-Data')).toBeNull();
    expect(res.headers.get('Set-Cookie')).toBe('__Host-hk_session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax');
    expect(await (await me(token)).json()).toEqual({ error: 'revoked' });
  });

  it('does not re-send the session cookie even when renewal was due', async () => {
    const { token } = await joinAs(core, 'Alice');
    core.clock.advance(2 * DAY_MS);
    const res = await core.request('/api/me/signout', { method: 'POST', headers: { ...cookieHeader(token), Origin: ORIGIN } });
    expect(res.status).toBe(204);
    expect(res.headers.get('Set-Cookie')).toMatch(/^__Host-hk_session=; Max-Age=0/);
  });

  it('requires the same Origin', async () => {
    const { token } = await joinAs(core, 'Alice');
    const res = await core.request('/api/me/signout', { method: 'POST', headers: cookieHeader(token) });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'bad_origin' });
    expect((await me(token)).status).toBe(200);
  });

  it('answers 401 without a session', async () => {
    const res = await core.request('/api/me/signout', { method: 'POST', headers: { Origin: ORIGIN } });
    expect(res.status).toBe(401);
  });
});

describe('GET /', () => {
  it('shows the welcome page without a session', async () => {
    const res = await core.request('/');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Welcome');
    expect(res.headers.get('Content-Security-Policy')).toContain("script-src 'self'");
  });

  it('shows the no-app page to a signed-in person without an app', async () => {
    const { token } = await joinAs(core, '<b>Alice</b>');
    const body = await (await core.request('/', { headers: cookieHeader(token) })).text();
    expect(body).toContain('Hi &lt;b&gt;Alice&lt;/b&gt;');
    expect(body).toContain('No app has been assigned');
  });
});

describe('dead session cookies', () => {
  const CLEAR = '__Host-hk_session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax';

  async function revokedToken(): Promise<string> {
    const { personId, token } = await joinAs(core, 'Alice');
    await sessions.revokeSession(core.svc, (await sessionRow(personId))!.id);
    return token;
  }

  it('clears the cookie of a revoked session on /api/me', async () => {
    const token = await revokedToken();
    const res = await me(token);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'revoked' });
    expect(res.headers.get('Set-Cookie')).toBe(CLEAR);
  });

  it('clears the cookie of an unknown well-formed token', async () => {
    const res = await me('Z'.repeat(43));
    expect(await res.json()).toEqual({ error: 'unauthenticated' });
    expect(res.headers.get('Set-Cookie')).toBe(CLEAR);
  });

  it('clears the cookie on the welcome page', async () => {
    const token = await revokedToken();
    const res = await core.request('/', { headers: cookieHeader(token) });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Welcome');
    expect(res.headers.get('Set-Cookie')).toBe(CLEAR);
  });

  it('clears the cookie when signing out with a revoked session', async () => {
    const token = await revokedToken();
    const res = await core.request('/api/me/signout', { method: 'POST', headers: { ...cookieHeader(token), Origin: ORIGIN } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'revoked' });
    expect(res.headers.get('Set-Cookie')).toBe(CLEAR);
  });

  // Chrome on a phone holds a response with Clear-Site-Data for minutes, then applies its cookie
  // late, which can delete a newer sign-in; the pages clear app data themselves instead.
  it('clears a dead cookie on pages, join links and the API without Clear-Site-Data', async () => {
    const withApp = await makeCore({ apps: [hello] });
    const used = await invites.createInvite(withApp.svc, (await people.createPerson(withApp.svc, { name: 'Alice' })).id);
    await postJoin(withApp, used.token);
    const valid = await invites.createInvite(withApp.svc, (await people.createPerson(withApp.svc, { name: 'Bob' })).id);
    const revoked = async () => {
      const { personId, token } = await joinAs(withApp, 'Carol');
      const row = await withApp.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, personId)).get();
      await sessions.revokeSession(withApp.svc, row!.id, { audit: true });
      return token;
    };
    for (const dead of [await revoked(), 'Z'.repeat(43)]) {
      const headers = cookieHeader(dead);
      const responses = {
        welcome: await withApp.request('/', { headers }),
        app: await withApp.request('/apps/hello/', { headers: { ...headers, 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } }),
        join: await withApp.request(`/join/${valid.token}`, { headers }),
        used: await withApp.request(`/join/${used.token}`, { headers }),
        me: await withApp.request('/api/me', { headers }),
      };
      for (const [name, res] of Object.entries(responses)) {
        expect(res.headers.getSetCookie(), name).toEqual([CLEAR]);
        expect(res.headers.get('Clear-Site-Data'), name).toBeNull();
      }
      expect(responses.app.status).toBe(302);
      expect(responses.used.status).toBe(410);
    }
  });

  it('never clears an active session and sends nothing without a cookie', async () => {
    const { token } = await joinAs(core, 'Bob');
    expect((await me(token)).headers.get('Set-Cookie')).toBeNull();
    expect((await core.request('/', { headers: cookieHeader(token) })).headers.get('Set-Cookie')).toBeNull();
    expect((await core.request('/api/me')).headers.get('Set-Cookie')).toBeNull();
    expect((await core.request('/')).headers.get('Set-Cookie')).toBeNull();
  });
});
