import { beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import {
  ADMIN_PAGE_HEADER,
  DAY_MS,
  hkAudit,
  hkChallenge,
  hkInvite,
  hkPairCode,
  hkPasskey,
  hkPerson,
  hkPersonRole,
  hkRate,
  hkSession,
  housekeeping,
  invites,
  people,
  permissions,
  roles,
  sessions,
  stepup,
  STEPUP_CAP_MS,
  STEPUP_EXTEND_EVERY_MS,
  STEPUP_WINDOW_MS,
} from '@housekey/core/internal';
import { adminApi, adminHeaders, adminPageNonceFor, ceremonyHeaders, makeAdmin, postJson, registerPasskey, stepUp, stepUpResponse, type TestAdmin } from '../../testing/src/admin';
import { cookieHeader, joinAs, makeCore, ORIGIN, type TestCore } from '../../testing/src/helpers';

let core: TestCore;
let admin: TestAdmin;

beforeEach(async () => {
  core = await makeCore({
    assets: {
      '/admin/index.html': '<!doctype html><meta name="hk-admin-page" content=""><title>admin spa</title>',
      '/admin/icon-192.png': 'png-192',
      '/admin/icon-512.png': 'png-512',
      '/admin/icon-maskable-512.png': 'png-maskable-512',
      '/admin/app.js': 'console.log("admin")',
      '/admin/manifest.webmanifest': '{"id":"/admin/"}',
    },
  });
  admin = await makeAdmin(core);
});

async function sessionOf(personId: string) {
  return core.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, personId)).get();
}

async function auditActions(): Promise<string[]> {
  return (await core.svc.db.orm.select({ action: hkAudit.action }).from(hkAudit)).map((r) => r.action);
}

describe('admin API gate', () => {
  it('answers 403 stepup_required without the step-up header, even while a step-up is live', async () => {
    const res = await core.request('/api/admin/people', { headers: { ...cookieHeader(admin.token), [ADMIN_PAGE_HEADER]: admin.nonce } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'stepup_required' });
    expect((await sessionOf(admin.personId))!.stepupUntil).toBeGreaterThan(core.clock.now);
  });

  it('answers 403 stepup_required for a wrong token and 200 for the right one', async () => {
    const wrong = await core.request('/api/admin/people', { headers: { ...adminHeaders(admin), 'X-HK-Stepup': 'A'.repeat(43) } });
    expect(wrong.status).toBe(403);
    expect((await adminApi(core, admin, 'GET', '/people')).status).toBe(200);
  });

  it('refuses the token with another session cookie of the same admin', async () => {
    const other = await joinAs(core, 'Second device');
    await core.svc.db.orm.update(hkSession).set({ personId: admin.personId }).where(eq(hkSession.personId, other.personId));
    expect((await core.request('/api/me', { headers: cookieHeader(other.token) }).then((r) => r.json())) as unknown).toMatchObject({ person: { id: admin.personId } });
    const otherNonce = await adminPageNonceFor(core, other.token);
    const res = await core.request('/api/admin/people', { headers: { ...cookieHeader(other.token), 'X-HK-Stepup': admin.stepup, [ADMIN_PAGE_HEADER]: otherNonce } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'stepup_required' });
  });

  it('needs the admin page nonce on every call and writes nothing without it, not even the step-up extension', async () => {
    core.clock.advance(STEPUP_EXTEND_EVERY_MS);
    const before = await sessionOf(admin.personId);
    const audit = (await auditActions()).length;
    const persons = (await core.svc.db.orm.select().from(hkPerson)).length;
    const { [ADMIN_PAGE_HEADER]: _nonce, ...withoutNonce } = adminHeaders(admin);
    const res = await core.request('/api/admin/people', {
      method: 'POST',
      headers: { ...withoutNonce, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Mallory' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'stepup_required', reason: 'admin_page', message: 'Open the admin section to confirm' });
    expect((await core.request('/api/admin/people', { headers: withoutNonce })).status).toBe(403);
    expect((await core.svc.db.orm.select().from(hkPerson)).length).toBe(persons);
    expect((await auditActions()).length).toBe(audit);
    const after = await sessionOf(admin.personId);
    expect(after!.stepupUntil).toBe(before!.stepupUntil);
    expect(after!.stepupTokenHash).toBe(before!.stepupTokenHash);
  });

  it('refuses the nonce of another session of the same admin, even with the right token', async () => {
    const other = await joinAs(core, 'Second device');
    await core.svc.db.orm.update(hkSession).set({ personId: admin.personId }).where(eq(hkSession.personId, other.personId));
    const res = await core.request('/api/admin/people', {
      headers: { ...adminHeaders(admin), [ADMIN_PAGE_HEADER]: await adminPageNonceFor(core, other.token) },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'stepup_required', reason: 'admin_page', message: 'Open the admin section to confirm' });
    expect((await adminApi(core, admin, 'GET', '/people')).status).toBe(200);
  });

  it('answers 401 without a session and 403 forbidden without the admin permission', async () => {
    expect((await core.request('/api/admin/people')).status).toBe(401);
    const bob = await joinAs(core, 'Bob');
    const res = await core.request('/api/admin/stepup/options', { method: 'POST', headers: { ...cookieHeader(bob.token), Origin: ORIGIN } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden' });
    const api = await core.request('/api/admin/people', { headers: { ...cookieHeader(bob.token), 'X-HK-Stepup': 'x' } });
    expect(await api.json()).toEqual({ error: 'forbidden' });
  });

  it('expires after 15 idle minutes', async () => {
    core.clock.advance(STEPUP_WINDOW_MS);
    expect((await adminApi(core, admin, 'GET', '/people')).status).toBe(403);
  });

  it('slides the window with activity, writing at most once a minute', async () => {
    const start = (await sessionOf(admin.personId))!.stepupUntil!;
    core.clock.advance(30_000);
    expect((await adminApi(core, admin, 'GET', '/people')).status).toBe(200);
    expect((await sessionOf(admin.personId))!.stepupUntil).toBe(start);
    core.clock.advance(30_000);
    expect((await adminApi(core, admin, 'GET', '/people')).status).toBe(200);
    expect((await sessionOf(admin.personId))!.stepupUntil).toBe(core.clock.now + STEPUP_WINDOW_MS);
    const extended = core.clock.now + STEPUP_WINDOW_MS;
    core.clock.advance(59_000);
    expect((await adminApi(core, admin, 'GET', '/people')).status).toBe(200);
    expect((await sessionOf(admin.personId))!.stepupUntil).toBe(extended);
    core.clock.advance(STEPUP_WINDOW_MS - 60_000);
    expect((await adminApi(core, admin, 'GET', '/people')).status).toBe(200);
  });

  it('never lasts more than 12 hours after the passkey assertion', async () => {
    const startedAt = core.clock.now;
    while (core.clock.now + 10 * 60_000 < startedAt + STEPUP_CAP_MS) {
      core.clock.advance(10 * 60_000);
      expect((await adminApi(core, admin, 'GET', '/people')).status).toBe(200);
    }
    expect((await sessionOf(admin.personId))!.stepupUntil).toBe(startedAt + STEPUP_CAP_MS);
    core.clock.now = startedAt + STEPUP_CAP_MS;
    expect((await adminApi(core, admin, 'GET', '/people')).status).toBe(403);
  });

  it('applies the API headers', async () => {
    const res = await adminApi(core, admin, 'GET', '/people');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
});

describe('step-up ceremony', () => {
  it('requires the admin page nonce and writes nothing without it', async () => {
    const before = (await auditActions()).length;
    for (const headers of [cookieHeader(admin.token), { ...cookieHeader(admin.token), 'X-HK-Admin-Page': 'x'.repeat(43) }]) {
      const res = await postJson(core, '/api/admin/stepup/options', {}, headers);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'stepup_required' });
      const verify = await postJson(core, '/api/admin/stepup/verify', { challengeId: 'x', response: {} }, headers);
      expect(verify.status).toBe(403);
    }
    expect(await core.svc.db.orm.select().from(hkChallenge)).toEqual([]);
    expect((await auditActions()).length).toBe(before);
  });

  it('refuses the nonce of one session with another session of the same admin', async () => {
    const other = await joinAs(core, 'Second device');
    await core.svc.db.orm.update(hkSession).set({ personId: admin.personId }).where(eq(hkSession.personId, other.personId));
    const nonce = (await ceremonyHeaders(core, admin.token))['X-HK-Admin-Page']!;
    const res = await postJson(core, '/api/admin/stepup/options', {}, { ...cookieHeader(other.token), 'X-HK-Admin-Page': nonce });
    expect(res.status).toBe(403);
    expect((await postJson(core, '/api/admin/stepup/options', {}, await ceremonyHeaders(core, other.token))).status).toBe(200);
  });

  it('writes no success when the session was revoked during the ceremony', async () => {
    const headers = await ceremonyHeaders(core, admin.token);
    const started = await postJson(core, '/api/admin/stepup/options', {}, headers);
    const { challengeId, options } = (await started.json()) as { challengeId: string; options: { challenge: string } };
    const response = await admin.passkey.assert(options);
    const lookup = await sessions.lookupSession(core.svc, admin.token);
    if (lookup.status !== 'active') throw new Error('session not active');
    const counter = (await core.svc.db.orm.select().from(hkPasskey).where(eq(hkPasskey.id, admin.passkey.id)).get())!.counter;
    await core.svc.db.orm.update(hkSession).set({ revokedAt: core.clock.now }).where(eq(hkSession.id, lookup.session.id));

    const result = await stepup.finishStepUp(core.svc, { id: 'hk.test', origin: ORIGIN }, lookup.session, { challengeId, response });
    expect(result.ok).toBe(false);
    expect((await auditActions()).filter((a) => a === 'stepup.success')).toHaveLength(1);
    expect((await core.svc.db.orm.select().from(hkPasskey).where(eq(hkPasskey.id, admin.passkey.id)).get())!.counter).toBe(counter);
  });

  it('fails with a passkey of another person and audits the failure', async () => {
    const bob = await people.createPerson(core.svc, { name: 'Bob' });
    const bobKey = await registerPasskey(core, bob.id);
    const res = await stepUpResponse(core, admin.token, bobKey);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'stepup_required' });
    const failure = await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'stepup.failure')).get();
    expect(JSON.parse(failure!.detail)).toEqual({ reason: 'passkey' });
  });

  it('refuses a replayed challenge and response', async () => {
    const started = await postJson(core, '/api/admin/stepup/options', {}, await ceremonyHeaders(core, admin.token));
    const { challengeId, options } = (await started.json()) as { challengeId: string; options: { challenge: string } };
    const response = await admin.passkey.assert(options);
    const first = await postJson(core, '/api/admin/stepup/verify', { challengeId, response }, await ceremonyHeaders(core, admin.token));
    expect(first.status).toBe(200);
    const replay = await postJson(core, '/api/admin/stepup/verify', { challengeId, response }, await ceremonyHeaders(core, admin.token));
    expect(replay.status).toBe(403);
    expect(await core.svc.db.orm.select().from(hkChallenge)).toEqual([]);
  });

  it('refuses a challenge issued to another session', async () => {
    const other = await joinAs(core, 'Second device');
    await core.svc.db.orm.update(hkSession).set({ personId: admin.personId }).where(eq(hkSession.personId, other.personId));
    const started = await postJson(core, '/api/admin/stepup/options', {}, await ceremonyHeaders(core, other.token));
    const { challengeId, options } = (await started.json()) as { challengeId: string; options: { challenge: string } };
    const res = await postJson(core, '/api/admin/stepup/verify', { challengeId, response: await admin.passkey.assert(options) }, await ceremonyHeaders(core, admin.token));
    expect(res.status).toBe(403);
  });

  it('refuses an assertion for another origin and one without user verification', async () => {
    for (const overrides of [{ origin: 'https://evil.test' }, { userVerified: false }]) {
      const started = await postJson(core, '/api/admin/stepup/options', {}, await ceremonyHeaders(core, admin.token));
      const { challengeId, options } = (await started.json()) as { challengeId: string; options: { challenge: string } };
      const response = await admin.passkey.assert(options, overrides);
      expect((await postJson(core, '/api/admin/stepup/verify', { challengeId, response }, await ceremonyHeaders(core, admin.token))).status).toBe(403);
    }
  });

  it('allows only the admin passkeys and asks for user verification', async () => {
    const started = await postJson(core, '/api/admin/stepup/options', {}, await ceremonyHeaders(core, admin.token));
    const { options } = (await started.json()) as { options: { allowCredentials: { id: string }[]; userVerification: string } };
    expect(options.allowCredentials.map((c) => c.id)).toEqual([admin.passkey.id]);
    expect(options.userVerification).toBe('required');
  });

  it('a new step-up replaces the previous token and updates the passkey counter', async () => {
    const second = await stepUp(core, admin.token, admin.passkey);
    expect((await adminApi(core, admin, 'GET', '/people')).status).toBe(403);
    expect((await adminApi(core, { ...admin, stepup: second }, 'GET', '/people')).status).toBe(200);
    const key = await core.svc.db.orm.select().from(hkPasskey).where(eq(hkPasskey.id, admin.passkey.id)).get();
    expect(key!.counter).toBe(admin.passkey.counter);
    expect(key!.lastUsedAt).toBe(core.clock.now);
    expect((await auditActions()).filter((a) => a === 'stepup.success')).toHaveLength(2);
  });
});

describe('single admin', () => {
  let adminRoleId: string;
  let bob: { personId: string; token: string };

  beforeEach(async () => {
    adminRoleId = (await roles.getRoleByName(core.svc, 'admin'))!.id;
    bob = await joinAs(core, 'Bob');
  });

  async function expectRefused(res: Response) {
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'single_admin' });
  }

  it('refuses adding admin to a role someone else holds', async () => {
    const family = await roles.createRole(core.svc, { name: 'family', permissions: ['notes.read'] });
    await roles.assignRole(core.svc, bob.personId, family.id);
    await expectRefused(await adminApi(core, admin, 'PATCH', `/roles/${family.id}`, { permissions: ['notes.read', 'admin'] }));
    const ownOnly = await roles.createRole(core.svc, { name: 'mine', permissions: [] });
    await roles.assignRole(core.svc, admin.personId, ownOnly.id);
    expect((await adminApi(core, admin, 'PATCH', `/roles/${ownOnly.id}`, { permissions: ['admin'] })).status).toBe(200);
  });

  it('refuses assigning an admin role to a second person', async () => {
    await expectRefused(await adminApi(core, admin, 'PUT', `/people/${bob.personId}/roles`, { roleIds: [adminRoleId] }));
    expect(await roles.rolesOf(core.svc, bob.personId)).toEqual([]);
  });

  it('refuses an allow-admin override for a second person', async () => {
    await expectRefused(await adminApi(core, admin, 'PUT', `/people/${bob.personId}/overrides`, { permission: 'admin', effect: 'allow' }));
  });

  it('refuses a deny-admin override on the last admin', async () => {
    await expectRefused(await adminApi(core, admin, 'PUT', `/people/${admin.personId}/overrides`, { permission: 'admin', effect: 'deny' }));
    expect((await adminApi(core, admin, 'PUT', `/people/${bob.personId}/overrides`, { permission: 'admin', effect: 'deny' })).status).toBe(200);
  });

  it('refuses enabling a disabled person who would become a second admin', async () => {
    await people.disablePerson(core.svc, bob.personId);
    await core.svc.db.orm.insert(hkPersonRole).values({ personId: bob.personId, roleId: adminRoleId });
    await expectRefused(await adminApi(core, admin, 'POST', `/people/${bob.personId}/enable`, {}));
    expect((await people.getPerson(core.svc, bob.personId))!.disabledAt).not.toBeNull();
  });

  it('refuses disabling the last admin', async () => {
    await expectRefused(await adminApi(core, admin, 'POST', `/people/${admin.personId}/disable`, {}));
    expect((await people.getPerson(core.svc, admin.personId))!.disabledAt).toBeNull();
  });

  it('refuses removing the admin role from the last admin', async () => {
    await expectRefused(await adminApi(core, admin, 'PUT', `/people/${admin.personId}/roles`, { roleIds: [] }));
    await expectRefused(await adminApi(core, admin, 'PATCH', `/roles/${adminRoleId}`, { permissions: [] }));
    expect(await roles.rolesOf(core.svc, admin.personId)).toEqual([adminRoleId]);
  });

  it('guards the service functions too', async () => {
    await expect(roles.assignRole(core.svc, bob.personId, adminRoleId)).rejects.toThrow(/one person/);
    await expect(permissions.setPermissionOverride(core.svc, bob.personId, 'admin', 'allow')).rejects.toThrow(/one person/);
    await expect(people.disablePerson(core.svc, admin.personId)).rejects.toThrow(/last admin/);
  });
});

describe('people, roles and invites', () => {
  it('creates, renames, assigns an app and edits settings, with audit rows', async () => {
    const created = await adminApi(core, admin, 'POST', '/people', { name: 'Grandma' });
    expect(created.status).toBe(201);
    const { person } = (await created.json()) as { person: { id: string } };
    expect((await adminApi(core, admin, 'PATCH', `/people/${person.id}`, { name: 'Oma', settings: { big: true } })).status).toBe(200);
    const detail = (await (await adminApi(core, admin, 'GET', `/people/${person.id}`)).json()) as { person: { name: string; settings: unknown } };
    expect(detail.person).toMatchObject({ name: 'Oma', settings: { big: true } });
    expect(await auditActions()).toEqual(expect.arrayContaining(['person.create', 'person.rename', 'settings.update']));
  });

  it('rejects an unknown app, invalid settings and bad bodies with 400 invalid_body', async () => {
    const bob = await people.createPerson(core.svc, { name: 'Bob' });
    const unknownApp = await adminApi(core, admin, 'PATCH', `/people/${bob.id}`, { appId: 'nope' });
    expect(unknownApp.status).toBe(400);
    expect(await unknownApp.json()).toEqual({ error: 'invalid_body', reason: 'unknown_app', message: 'Unknown app' });
    expect((await adminApi(core, admin, 'PATCH', `/people/${bob.id}`, { settings: [1] })).status).toBe(400);
    expect((await adminApi(core, admin, 'PATCH', `/people/${bob.id}`, { settings: { x: 'y'.repeat(9000) } })).status).toBe(400);
    expect((await adminApi(core, admin, 'POST', '/people', { name: '  ' })).status).toBe(400);
    expect((await adminApi(core, admin, 'POST', '/roles', { name: 'x', permissions: ['Bad Permission'] })).status).toBe(400);
  });

  it('answers 415, 413 and 400 for bad request bodies on an admin route', async () => {
    const headers = { ...adminHeaders(admin), Origin: ORIGIN };
    const text = await core.request('/api/admin/people', { method: 'POST', headers: { ...headers, 'Content-Type': 'text/plain' }, body: '{}' });
    expect(text.status).toBe(415);
    const big = await core.request('/api/admin/people', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x'.repeat(70_000) }),
    });
    expect(big.status).toBe(413);
    const broken = await core.request('/api/admin/people', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{' });
    expect(broken.status).toBe(400);
    expect(await broken.json()).toMatchObject({ error: 'invalid_body' });
  });

  it('answers 404 for unknown people and writes no audit row for a change that matched nothing', async () => {
    const before = (await auditActions()).length;
    expect((await adminApi(core, admin, 'PATCH', '/people/nobody', { name: 'X' })).status).toBe(404);
    expect(await people.renamePerson(core.svc, 'nobody', 'X')).toBe(false);
    expect(await people.disablePerson(core.svc, 'nobody')).toBe(false);
    expect(await invites.revokeInvite(core.svc, 'nothing')).toBe(false);
    expect((await auditActions()).length).toBe(before);
  });

  it('creates and renames roles, refusing duplicate names', async () => {
    const res = await adminApi(core, admin, 'POST', '/roles', { name: 'family', permissions: ['notes.write', 'notes.read'] });
    expect(res.status).toBe(201);
    const { role } = (await res.json()) as { role: { id: string; permissions: string[] } };
    expect(role.permissions).toEqual(['notes.read', 'notes.write']);
    expect((await adminApi(core, admin, 'POST', '/roles', { name: 'family', permissions: [] })).status).toBe(400);
    expect((await adminApi(core, admin, 'PATCH', `/roles/${role.id}`, { name: 'kids' })).status).toBe(200);
    expect((await roles.listRoles(core.svc)).map((r) => r.name)).toEqual(['admin', 'kids']);
  });

  it('returns the invite URL once and stores only its hash', async () => {
    const bob = await people.createPerson(core.svc, { name: 'Bob' });
    const res = await adminApi(core, admin, 'POST', `/people/${bob.id}/invites`, { days: 3 });
    expect(res.status).toBe(201);
    const { url, expiresAt } = (await res.json()) as { url: string; expiresAt: number };
    expect(url).toMatch(/^https:\/\/hk\.test\/join\/[A-Za-z0-9_-]{43}$/);
    expect(expiresAt).toBe(core.clock.now + 3 * DAY_MS);
    const token = url.split('/').pop()!;
    const rows = await core.svc.db.orm.select().from(hkInvite).where(eq(hkInvite.personId, bob.id));
    expect(JSON.stringify(rows)).not.toContain(token);
    expect((await adminApi(core, admin, 'POST', `/people/${bob.id}/invites`, { days: 31 })).status).toBe(400);
    const audit = await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'invite.create'));
    expect(JSON.stringify(audit)).not.toContain(token);
  });

  it('lists invites with status and the device that used one', async () => {
    const bob = await people.createPerson(core.svc, { name: 'Bob' });
    const { url } = (await (await adminApi(core, admin, 'POST', `/people/${bob.id}/invites`, {})).json()) as { url: string };
    await core.request(new URL(url).pathname, { method: 'POST', headers: { Origin: ORIGIN, 'User-Agent': 'Mozilla/5.0 (iPhone)' } });
    await adminApi(core, admin, 'POST', `/people/${bob.id}/invites`, {});
    const detail = (await (await adminApi(core, admin, 'GET', `/people/${bob.id}`)).json()) as {
      invites: { status: string; sessionUserAgent: string | null }[];
      sessions: { createdVia: string; active: boolean }[];
    };
    expect(detail.invites.map((i) => i.status)).toEqual(['live', 'used']);
    expect(detail.invites[1]!.sessionUserAgent).toBe('Mozilla/5.0 (iPhone)');
    expect(detail.sessions).toEqual([expect.objectContaining({ createdVia: 'invite', active: true })]);
    const list = (await (await adminApi(core, admin, 'GET', '/people')).json()) as {
      people: { id: string; liveInvites: number; lastSeenAt: number | null }[];
    };
    expect(list.people.find((p) => p.id === bob.id)).toMatchObject({ liveInvites: 1, lastSeenAt: core.clock.now });
    await people.createPerson(core.svc, { name: 'Carol' });
    const again = (await (await adminApi(core, admin, 'GET', '/people')).json()) as typeof list;
    expect(again.people.find((p) => p.id !== bob.id && p.id !== admin.personId)).toMatchObject({ liveInvites: 0, lastSeenAt: null });
  });

  it('disabling a person revokes their sessions and live invites', async () => {
    const bob = await joinAs(core, 'Bob');
    const live = await invites.createInvite(core.svc, bob.personId);
    expect((await adminApi(core, admin, 'POST', `/people/${bob.personId}/disable`, {})).status).toBe(200);
    expect((await core.request('/api/me', { headers: cookieHeader(bob.token) })).status).toBe(401);
    expect((await core.svc.db.orm.select().from(hkInvite).where(eq(hkInvite.id, live.id)).get())!.revokedAt).toBe(core.clock.now);
    expect((await core.svc.db.orm.select().from(hkSession).where(and(eq(hkSession.personId, bob.personId))).get())!.revokedAt).toBe(core.clock.now);
    expect((await adminApi(core, admin, 'POST', `/people/${bob.personId}/invites`, {})).status).toBe(400);
  });

  it('enables a disabled person again, audited once, without restoring old sessions', async () => {
    const bob = await joinAs(core, 'Bob');
    await adminApi(core, admin, 'POST', `/people/${bob.personId}/disable`, {});
    const res = await adminApi(core, admin, 'POST', `/people/${bob.personId}/enable`, {});
    expect(res.status).toBe(200);
    expect(((await res.json()) as { person: { disabledAt: number | null } }).person.disabledAt).toBeNull();
    expect((await adminApi(core, admin, 'POST', `/people/${bob.personId}/enable`, {})).status).toBe(200);
    expect((await auditActions()).filter((a) => a === 'person.enable')).toHaveLength(1);
    expect((await core.request('/api/me', { headers: cookieHeader(bob.token) })).status).toBe(401);
    expect((await adminApi(core, admin, 'POST', `/people/${bob.personId}/invites`, {})).status).toBe(201);
    expect((await adminApi(core, admin, 'POST', '/people/nobody/enable', {})).status).toBe(404);
  });
});

describe('sessions', () => {
  it('lists, labels and revokes sessions; revoking all is audited once per person', async () => {
    const bob = await joinAs(core, 'Bob');
    const second = await core.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, bob.personId)).get();
    const list = (await (await adminApi(core, admin, 'GET', '/sessions')).json()) as { sessions: { id: string; personName: string }[] };
    expect(list.sessions.map((s) => s.personName).sort()).toEqual(['Admin', 'Bob']);
    expect((await adminApi(core, admin, 'PATCH', `/sessions/${second!.id}`, { label: "Bob's phone" })).status).toBe(200);
    expect((await sessionOf(bob.personId))!.label).toBe("Bob's phone");

    expect((await adminApi(core, admin, 'POST', `/sessions/${second!.id}/revoke`, {})).status).toBe(200);
    expect((await adminApi(core, admin, 'POST', `/sessions/${second!.id}/revoke`, {})).status).toBe(404);
    expect((await core.request('/api/me', { headers: cookieHeader(bob.token) })).status).toBe(401);

    const again = await joinAs(core, 'Carol');
    await core.svc.db.orm.update(hkSession).set({ personId: bob.personId }).where(eq(hkSession.personId, again.personId));
    const res = await adminApi(core, admin, 'POST', `/people/${bob.personId}/sessions/revoke`, {});
    expect(await res.json()).toEqual({ revoked: 1 });
    const all = await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'session.revoke_all'));
    expect(all.map((a) => a.target)).toEqual([bob.personId]);
  });
});

describe('passkeys', () => {
  it('lists the admin passkeys without key material', async () => {
    const body = (await (await adminApi(core, admin, 'GET', '/passkeys')).json()) as { passkeys: Record<string, unknown>[] };
    expect(body.passkeys).toHaveLength(1);
    expect(body.passkeys[0]).not.toHaveProperty('publicKey');
  });

  it('adds a passkey only after a recent assertion, with excludeCredentials', async () => {
    core.clock.advance(6 * 60_000);
    const stale = await adminApi(core, admin, 'POST', '/passkeys/options', {});
    expect(stale.status).toBe(403);
    expect(await stale.json()).toEqual({ error: 'stepup_required', reason: 'fresh', message: 'Confirm with your passkey again' });
    admin.stepup = await stepUp(core, admin.token, admin.passkey);
    const started = await adminApi(core, admin, 'POST', '/passkeys/options', {});
    const { challengeId, options } = (await started.json()) as {
      challengeId: string;
      options: { challenge: string; excludeCredentials: { id: string }[]; attestation: string };
    };
    expect(options.excludeCredentials.map((c) => c.id)).toEqual([admin.passkey.id]);
    expect(options.attestation).toBe('none');
    const { softPasskey } = await import('../../testing/src/webauthn');
    const laptop = await softPasskey(ORIGIN);
    const added = await adminApi(core, admin, 'POST', '/passkeys', { challengeId, response: await laptop.register(options), name: 'Laptop' });
    expect(added.status).toBe(201);
    expect((await core.svc.db.orm.select().from(hkPasskey)).map((p) => p.name).sort()).toEqual(['Laptop', 'Test key']);
    expect(await stepUp(core, admin.token, laptop)).toBeTruthy();
    expect(await auditActions()).toContain('passkey.add');
  });

  it('removes a passkey but never the last one', async () => {
    const extra = await registerPasskey(core, admin.personId, 'Spare');
    expect((await adminApi(core, admin, 'DELETE', `/passkeys/${extra.id}`)).status).toBe(200);
    const last = await adminApi(core, admin, 'DELETE', `/passkeys/${admin.passkey.id}`);
    expect(last.status).toBe(400);
    expect((await core.svc.db.orm.select().from(hkPasskey)).length).toBe(1);
    expect((await adminApi(core, admin, 'DELETE', '/passkeys/unknown')).status).toBe(404);
    expect((await auditActions()).filter((a) => a === 'passkey.remove')).toHaveLength(1);
  });
});

describe('admin assets', () => {
  it('serves the SPA for deep links, files from assets, with the admin headers', async () => {
    const deep = await core.request('/admin/people/x', { headers: cookieHeader(admin.token) });
    expect(deep.status).toBe(200);
    expect(await deep.text()).toContain('admin spa');
    for (const [name, value] of [
      ['Cross-Origin-Opener-Policy', 'same-origin'],
      ['Cache-Control', 'private, no-store'],
      ['Vary', 'Cookie'],
      ['X-Content-Type-Options', 'nosniff'],
    ]) {
      expect(deep.headers.get(name!), name).toBe(value);
    }
    expect(deep.headers.get('Content-Security-Policy')).toContain("script-src 'self'");
    const file = await core.request('/admin/app.js', { headers: cookieHeader(admin.token) });
    expect(await file.text()).toBe('console.log("admin")');
    expect(file.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    const root = await core.request('/admin', { headers: cookieHeader(admin.token) });
    expect(root.status).toBe(302);
    expect(root.headers.get('Location')).toBe('/admin/');
    expect((await core.request('/admin/missing.js', { headers: cookieHeader(admin.token) })).status).toBe(404);
  });

  it('offers everyone else passkey sign-in instead of the admin section, hides its files, but serves the manifest', async () => {
    const bob = await joinAs(core, 'Bob');
    for (const headers of [{}, cookieHeader(bob.token)]) {
      const root = await core.request('/admin', { headers });
      expect(root.status).toBe(302);
      expect(root.headers.get('Location')).toBe('/admin/');
      for (const path of ['/admin/', '/admin/people/x']) {
        const res = await core.request(path, { headers });
        expect(res.status, path).toBe(200);
        const body = await res.text();
        expect(body).not.toContain('admin spa');
        expect(body).not.toContain('hk-admin-page');
        expect(body).toContain('<script src="/_hk/signin.js" defer></script>');
      }
      const file = await core.request('/admin/app.js', { headers });
      expect(file.status).toBe(404);
      expect(await file.text()).not.toContain('console.log');
    }
    const manifest = await core.request('/admin/manifest.webmanifest');
    expect(manifest.status).toBe(200);
    expect(await manifest.text()).toBe('{"id":"/admin/"}');
    expect((await core.request('/admin/', { method: 'POST', headers: { ...cookieHeader(admin.token), Origin: ORIGIN } })).status).toBe(404);
  });

  it('does not need a step-up to load the SPA', async () => {
    core.clock.advance(STEPUP_CAP_MS);
    expect((await core.request('/admin/', { headers: cookieHeader(admin.token) })).status).toBe(200);
  });
});

describe('audit and housekeeping', () => {
  it('returns the latest audit entries with names', async () => {
    const body = (await (await adminApi(core, admin, 'GET', '/audit')).json()) as { entries: { action: string; actorName: string | null }[] };
    expect(body.entries[0]).toMatchObject({ action: 'stepup.success', actorName: 'Admin' });
  });

  it('resolves targets to people, roles, invites and devices', async () => {
    const bob = await joinAs(core, 'Bob');
    const role = (await (await adminApi(core, admin, 'POST', '/roles', { name: 'family', permissions: [] })).json()) as { role: { id: string } };
    const invite = (await (await adminApi(core, admin, 'POST', `/people/${bob.personId}/invites`, {})).json()) as { id: string };
    const session = (await sessions.listSessions(core.svc, bob.personId))[0]!;
    await adminApi(core, admin, 'PATCH', `/sessions/${session.id}`, { label: 'Kitchen tablet' });
    await adminApi(core, admin, 'POST', `/sessions/${session.id}/revoke`, {});
    const { entries } = (await (await adminApi(core, admin, 'GET', '/audit')).json()) as {
      entries: { action: string; target: string | null; targetName: string | null; targetDevice: unknown }[];
    };
    const find = (action: string) => entries.find((e) => e.action === action)!;
    expect(find('role.create')).toMatchObject({ target: role.role.id, targetName: 'family', targetDevice: null });
    expect(find('invite.create')).toMatchObject({ target: invite.id, targetName: 'Bob' });
    expect(find('session.revoke')).toMatchObject({
      target: session.id,
      targetName: 'Bob',
      targetDevice: { personName: 'Bob', label: 'Kitchen tablet', userAgent: session.userAgent },
    });
  });

  it('removes expired rows, ended sessions and unused invites after 30 days, used invites after a session lifetime, and trims the audit log', async () => {
    const now = core.clock.now;
    const old = now - 31 * DAY_MS;
    const bob = await people.createPerson(core.svc, { name: 'Bob' });
    const row = (id: string, extra: Partial<typeof hkSession.$inferInsert>) => ({
      id,
      personId: bob.id,
      tokenHash: id,
      createdAt: old,
      lastSeenAt: old,
      expiresAt: now + DAY_MS,
      createdVia: 'invite' as const,
      ...extra,
    });
    await core.svc.db.orm.insert(hkSession).values([
      row('revoked-old', { revokedAt: old }),
      row('revoked-recent', { revokedAt: now - DAY_MS }),
      row('expired-old', { expiresAt: old }),
      row('live', {}),
    ]);
    const invite = (id: string, extra: Partial<typeof hkInvite.$inferInsert>) => ({
      id,
      personId: bob.id,
      tokenHash: id,
      createdAt: old,
      expiresAt: now + DAY_MS,
      ...extra,
    });
    await core.svc.db.orm.insert(hkInvite).values([invite('used-old', { usedAt: now - 401 * DAY_MS, expiresAt: old }), invite('used-recent', { usedAt: old, expiresAt: old }), invite('expired-old', { expiresAt: old }), invite('live', {})]);
    await core.svc.db.orm.insert(hkChallenge).values([
      { id: 'c-old', sessionId: null, purpose: 'stepup', challenge: 'x', expiresAt: now - 1 },
      { id: 'c-live', sessionId: null, purpose: 'stepup', challenge: 'y', expiresAt: now + 1000 },
    ]);
    const code = (id: string, extra: Partial<typeof hkPairCode.$inferInsert>) => ({
      id,
      personId: bob.id,
      issuedBySessionId: 'live',
      codeHash: id,
      createdAt: now,
      expiresAt: now + 1000,
      ...extra,
    });
    const twoHoursAgo = now - 2 * 60 * 60_000;
    await core.svc.db.orm.insert(hkPairCode).values([
      code('p-expired', { createdAt: twoHoursAgo, expiresAt: twoHoursAgo + 600_000 }),
      code('p-used', { createdAt: twoHoursAgo, usedAt: twoHoursAgo + 1000 }),
      code('p-recent', { createdAt: now - 10 * 60_000, expiresAt: now - 1 }),
      code('p-live', {}),
    ]);
    await core.svc.db.orm.insert(hkRate).values([
      { key: 'old', windowStart: now - 2 * 60 * 60_000, count: 3 },
      { key: 'current', windowStart: now - 60_000, count: 1 },
    ]);
    await core.svc.db.orm.run(sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10010)
      INSERT INTO hk_audit (id, at, actor_person_id, action, target, detail) SELECT 'bulk-' || i, ${old} + i, NULL, 'test.bulk', NULL, '{}' FROM n`);

    await housekeeping.runHousekeeping(core.svc);

    const ids = async (table: typeof hkSession | typeof hkInvite | typeof hkChallenge | typeof hkPairCode) =>
      (await core.svc.db.orm.select({ id: table.id }).from(table)).map((r) => r.id).sort();
    expect((await ids(hkSession)).filter((id) => !id.includes('-') || id.startsWith('revoked') || id.startsWith('expired') || id === 'live')).toEqual(
      expect.arrayContaining(['live', 'revoked-recent']),
    );
    expect(await ids(hkSession)).not.toContain('revoked-old');
    expect(await ids(hkSession)).not.toContain('expired-old');
    expect(await ids(hkInvite)).not.toEqual(expect.arrayContaining(['used-old']));
    expect(await ids(hkInvite)).toEqual(expect.arrayContaining(['live', 'used-recent']));
    expect(await ids(hkInvite)).not.toContain('expired-old');
    expect(await ids(hkChallenge)).toEqual(['c-live']);
    // A code from the last hour still counts towards the creation limit, so it stays even when expired.
    expect(await ids(hkPairCode)).toEqual(['p-live', 'p-recent']);
    expect((await core.svc.db.orm.select().from(hkRate)).map((r) => r.key)).toEqual(['current']);
    const [{ count }] = (await core.svc.db.orm.all(sql`SELECT count(*) AS count FROM hk_audit`)) as [{ count: number }];
    expect(count).toBe(10_000);
    const newest = await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'stepup.success'));
    expect(newest).toHaveLength(1);
    expect(await core.svc.db.orm.select().from(hkPerson).where(eq(hkPerson.id, bob.id))).toHaveLength(1);
  });

  it('runs after a successful step-up', async () => {
    const waits: Promise<unknown>[] = [];
    await core.svc.db.orm.insert(hkChallenge).values({ id: 'c-old', sessionId: null, purpose: 'stepup', challenge: 'x', expiresAt: core.clock.now - 1 });
    const started = await postJson(core, '/api/admin/stepup/options', {}, await ceremonyHeaders(core, admin.token));
    const { challengeId, options } = (await started.json()) as { challengeId: string; options: { challenge: string } };
    const res = await core.app.fetch(
      new Request(`${ORIGIN}/api/admin/stepup/verify`, {
        method: 'POST',
        headers: { ...(await ceremonyHeaders(core, admin.token)), Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId, response: await admin.passkey.assert(options) }),
      }),
      { platform: { clientIp: null, waitUntil: (p) => waits.push(p) } },
    );
    expect(res.status).toBe(200);
    await Promise.all(waits);
    expect(await core.svc.db.orm.select().from(hkChallenge)).toEqual([]);
  });
});

describe('admin page and its nonce', () => {
  it('serves the admin page only to top-level navigations, with the nonce of this session', async () => {
    const navigate = { ...cookieHeader(admin.token), 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
    const page = await core.request('/admin/people/x', { headers: navigate });
    expect(page.status).toBe(200);
    expect(page.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    const nonce = (await ceremonyHeaders(core, admin.token))['X-HK-Admin-Page'];
    expect(await page.text()).toContain(`<meta name="hk-admin-page" content="${nonce}">`);
    for (const [mode, dest] of [
      ['cors', 'empty'],
      ['no-cors', 'empty'],
      ['navigate', 'iframe'],
      ['same-origin', 'empty'],
    ]) {
      const res = await core.request('/admin/', { headers: { ...cookieHeader(admin.token), 'Sec-Fetch-Mode': mode!, 'Sec-Fetch-Dest': dest! } });
      expect(res.status, `${mode} ${dest}`).toBe(404);
      expect(await res.text()).not.toContain(nonce!);
    }
    const script = await core.request('/admin/app.js', { headers: { ...cookieHeader(admin.token), 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'script' } });
    expect(script.status).toBe(200);
  });

  it('serves the manifest and the icons without a session', async () => {
    expect(await (await core.request('/admin/icon-192.png')).text()).toBe('png-192');
    expect(await (await core.request('/admin/icon-512.png')).text()).toBe('png-512');
    expect(await (await core.request('/admin/icon-maskable-512.png')).text()).toBe('png-maskable-512');
    expect((await core.request('/admin/icon-100.png')).status).toBe(404);
  });
});

describe('keeping the admin signed in', () => {
  it('refuses to revoke the session making the call', async () => {
    const own = await sessions.lookupSession(core.svc, admin.token);
    if (own.status !== 'active') throw new Error('not active');
    const res = await adminApi(core, admin, 'POST', `/sessions/${own.session.id}/revoke`, {});
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_body' });
    expect((await adminApi(core, admin, 'GET', '/people')).status).toBe(200);
  });

  it('signs out the admin\'s other devices but keeps this one', async () => {
    const other = await joinAs(core, 'Second device');
    await core.svc.db.orm.update(hkSession).set({ personId: admin.personId }).where(eq(hkSession.personId, other.personId));
    const res = await adminApi(core, admin, 'POST', `/people/${admin.personId}/sessions/revoke`, {});
    expect(await res.json()).toEqual({ revoked: 1 });
    expect((await core.request('/api/me', { headers: cookieHeader(other.token) })).status).toBe(401);
    expect((await adminApi(core, admin, 'GET', '/people')).status).toBe(200);
  });
});

describe('person changes', () => {
  it('validates every field before writing any', async () => {
    const bob = await people.createPerson(core.svc, { name: 'Bob' });
    const before = (await auditActions()).length;
    const res = await adminApi(core, admin, 'PATCH', `/people/${bob.id}`, { name: 'Oma', appId: 'nope' });
    expect(res.status).toBe(400);
    expect((await people.getPerson(core.svc, bob.id))!.name).toBe('Bob');
    expect((await adminApi(core, admin, 'PATCH', `/people/${bob.id}`, { name: 'Oma', settings: 'x' })).status).toBe(400);
    expect((await people.getPerson(core.svc, bob.id))!.name).toBe('Bob');
    expect((await auditActions()).length).toBe(before);
  });
});

describe('pairing codes for the admin', () => {
  function pairCode(token: string, extra: Record<string, string> = {}) {
    return core.request('/api/me/pair-code', { method: 'POST', headers: { ...cookieHeader(token), Origin: ORIGIN, ...extra } });
  }

  it('need the admin page nonce and a step-up token for the admin person', async () => {
    const without = await pairCode(admin.token);
    expect(without.status).toBe(403);
    expect(await without.json()).toEqual({ error: 'stepup_required' });
    expect((await pairCode(admin.token, { 'X-HK-Stepup': 'wrong', [ADMIN_PAGE_HEADER]: admin.nonce })).status).toBe(403);
    expect((await pairCode(admin.token, { 'X-HK-Stepup': admin.stepup })).status).toBe(403);
    expect(await core.svc.db.orm.select().from(hkPairCode)).toHaveLength(0);
    const withToken = await pairCode(admin.token, { 'X-HK-Stepup': admin.stepup, [ADMIN_PAGE_HEADER]: admin.nonce });
    expect(withToken.status).toBe(200);
    expect(await withToken.json()).toMatchObject({ code: expect.stringMatching(/^\d{8}$/) });
  });

  it('work as before for everyone else', async () => {
    const bob = await joinAs(core, 'Bob');
    expect((await pairCode(bob.token)).status).toBe(200);
  });
});
