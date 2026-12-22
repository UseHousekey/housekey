import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { audit, hkPerson, hkSession, people, roles, STEPUP_WINDOW_MS, FRESH_ASSERTION_MS, type HousekeyModule } from '@housekey/core/internal';
import { adminApi, makeAdmin, registerPasskey, stepUp, type TestAdmin } from '../../testing/src/admin';
import { cookieHeader, execute, joinAs, makeCore, ORIGIN, queryRows, type TestCore, type TestPerson } from '../../testing/src/helpers';

const NAME = 'Bartholomew';

/** A module with the person's own rows (cascade) and shared rows that keep existing without them (set null). */
const shelf: HousekeyModule = {
  id: 'shelf',
  permissions: [{ id: 'shelf.read', description: 'Read the shelf' }],
  migrations: [
    {
      id: '0001_init',
      sql: `CREATE TABLE shelf_own (
  id TEXT PRIMARY KEY NOT NULL,
  person_id TEXT NOT NULL REFERENCES hk_person(id) ON DELETE CASCADE,
  body TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE shelf_shared (
  id TEXT PRIMARY KEY NOT NULL,
  added_by TEXT REFERENCES hk_person(id) ON DELETE SET NULL,
  body TEXT NOT NULL
);`,
    },
  ],
  routes(r) {
    r.get('/', { permission: 'signed-in' }, (c) => c.json({ ok: true }));
  },
};

let core: TestCore;
let admin: TestAdmin;
let bob: TestPerson;

beforeEach(async () => {
  core = await makeCore({ modules: [shelf] });
  admin = await makeAdmin(core, 'Alice');
  bob = await joinAs(core, NAME);
});

/** Every row of every table, except the audit log, that mentions `text`. */
async function rowsMentioning(text: string, options: { audit?: boolean } = {}): Promise<{ table: string; row: unknown }[]> {
  const tables = await queryRows<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
  );
  const found: { table: string; row: unknown }[] = [];
  for (const { name } of tables) {
    if (name === 'hk_audit' && !options.audit) continue;
    for (const row of await queryRows<unknown>(`SELECT * FROM "${name}"`)) {
      if (JSON.stringify(row).includes(text)) found.push({ table: name, row });
    }
  }
  return found;
}

async function sessionIdOf(personId: string): Promise<string> {
  return (await core.svc.db.orm.select({ id: hkSession.id }).from(hkSession).where(eq(hkSession.personId, personId)).get())!.id;
}

/** Gives Bob something in every table that refers to a person, names included where the framework keeps them. */
async function fillEverything(): Promise<void> {
  const role = await roles.createRole(core.svc, { name: 'family', permissions: ['shelf.read'] });
  await roles.assignRole(core.svc, bob.personId, role.id);
  expect((await adminApi(core, admin, 'PUT', `/people/${bob.personId}/overrides`, { permission: 'extra', effect: 'allow' })).status).toBe(200);
  expect((await adminApi(core, admin, 'PATCH', `/people/${bob.personId}`, { name: `${NAME} Jr` })).status).toBe(200);
  const sessionId = await sessionIdOf(bob.personId);
  expect((await adminApi(core, admin, 'PATCH', `/sessions/${sessionId}`, { label: `${NAME}'s phone` })).status).toBe(200);
  expect((await core.request('/api/me/pair-code', { method: 'POST', headers: { ...cookieHeader(bob.token), Origin: ORIGIN } })).status).toBe(200);
  expect((await adminApi(core, admin, 'POST', `/people/${bob.personId}/invites`, {})).status).toBe(201);
  await core.push.subscribe(bob);
  const passkey = await registerPasskey(core, bob.personId, `${NAME}'s key`);
  await audit.writeAudit(core.svc, { actorPersonId: bob.personId, action: 'passkey.add', target: passkey.id, detail: { name: `${NAME}'s key` } });
  await execute("INSERT INTO hk_challenge (id, session_id, purpose, challenge, expires_at) VALUES ('ch1', ?, 'stepup', 'x', ?)", sessionId, core.clock.now + 60_000);
  await execute("INSERT INTO hk_rate (key, window_start, count) VALUES (?, ?, 1)", `notify:shelf:${bob.personId}`, core.clock.now);
  await execute("INSERT INTO shelf_own (id, person_id, body) VALUES ('own1', ?, 'mine')", bob.personId);
  await execute("INSERT INTO shelf_shared (id, added_by, body) VALUES ('shared1', ?, 'ours')", bob.personId);
  await execute("INSERT INTO shelf_shared (id, added_by, body) VALUES ('shared2', ?, 'theirs')", admin.personId);
}

async function disableBob(): Promise<void> {
  expect((await adminApi(core, admin, 'POST', `/people/${bob.personId}/disable`, {})).status).toBe(200);
}

describe('deleting a person', () => {
  it('removes the person, every framework row about them and their own module rows, and keeps shared rows without them', async () => {
    await fillEverything();
    expect((await rowsMentioning(bob.personId)).map((f) => f.table)).toEqual(
      expect.arrayContaining(['hk_person', 'hk_person_role', 'hk_person_permission', 'hk_session', 'hk_invite', 'hk_pair_code', 'hk_passkey', 'hk_push_subscription', 'hk_rate', 'shelf_own', 'shelf_shared']),
    );
    await disableBob();

    const res = await adminApi(core, admin, 'DELETE', `/people/${bob.personId}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    expect(await rowsMentioning(bob.personId)).toEqual([]);
    expect(await queryRows('SELECT id, added_by AS addedBy, body FROM shelf_shared ORDER BY id')).toEqual([
      { id: 'shared1', addedBy: null, body: 'ours' },
      { id: 'shared2', addedBy: admin.personId, body: 'theirs' },
    ]);
    expect(await queryRows('SELECT id FROM shelf_own')).toEqual([]);
    expect(await queryRows("SELECT id FROM hk_challenge WHERE id = 'ch1'")).toEqual([]);
    expect(await people.getPerson(core.svc, admin.personId)).not.toBeNull();
    expect((await adminApi(core, admin, 'GET', `/people/${bob.personId}`)).status).toBe(404);
  });

  it('keeps the audit entries without the name, shows them as a deleted person and audits the delete', async () => {
    await fillEverything();
    await disableBob();
    expect((await rowsMentioning(NAME, { audit: true })).length).toBeGreaterThan(0);
    expect((await adminApi(core, admin, 'DELETE', `/people/${bob.personId}`)).status).toBe(200);

    expect(await rowsMentioning(NAME, { audit: true })).toEqual([]);
    const entries = ((await (await adminApi(core, admin, 'GET', '/audit')).json()) as {
      entries: { action: string; actorPersonId: string | null; actorName: string | null; actorDeleted: boolean; target: string | null; targetName: string | null; targetDeleted: boolean; detail: Record<string, unknown> }[];
    }).entries;
    const deleted = entries.find((e) => e.action === 'person.delete')!;
    expect(deleted).toMatchObject({ actorPersonId: admin.personId, actorName: 'Alice', actorDeleted: false, target: bob.personId, targetName: null, targetDeleted: true, detail: {} });
    expect(entries.find((e) => e.action === 'person.create' && e.target === bob.personId)).toMatchObject({ targetName: null, targetDeleted: true, detail: {} });
    expect(entries.find((e) => e.action === 'person.rename')).toMatchObject({ targetDeleted: true, detail: {} });
    expect(entries.find((e) => e.action === 'person.disable')).toMatchObject({ actorName: 'Alice', targetDeleted: true });
    expect(entries.find((e) => e.action === 'invite.create' && e.detail.personId === bob.personId)).toMatchObject({ targetDeleted: true });
    expect(entries.find((e) => e.action === 'pair.create')).toMatchObject({ actorPersonId: bob.personId, actorName: null, actorDeleted: true });
    expect(entries.find((e) => e.action === 'pair.create')!.detail).not.toHaveProperty('label');
    expect(entries.find((e) => e.action === 'pair.create')!.detail).not.toHaveProperty('userAgent');
    expect(entries.find((e) => e.action === 'session.label')!.detail).toEqual({ personId: bob.personId });
    expect(entries.find((e) => e.action === 'passkey.add' && e.actorPersonId === bob.personId)).toMatchObject({ actorDeleted: true, detail: {} });
    // The admin's own entries keep their names; only the deleted person's are cleared.
    expect(entries.find((e) => e.action === 'role.create')!.detail).toMatchObject({ name: 'family' });
    expect(entries.find((e) => e.action === 'person.create' && e.target === admin.personId)).toMatchObject({ targetName: 'Alice', targetDeleted: false });
  });

  it('takes the name out of device labels whose sessions housekeeping already removed', async () => {
    await fillEverything();
    await disableBob();
    // Housekeeping deletes sessions that ended more than 30 days ago.
    await execute('DELETE FROM hk_push_subscription WHERE person_id = ?', bob.personId);
    await execute('DELETE FROM hk_session WHERE person_id = ?', bob.personId);
    expect((await rowsMentioning(NAME, { audit: true })).map((f) => f.table)).toContain('hk_audit');
    expect((await adminApi(core, admin, 'DELETE', `/people/${bob.personId}`)).status).toBe(200);
    expect(await rowsMentioning(NAME, { audit: true })).toEqual([]);
  });

  it('marks a revoked invite of a deleted person as theirs', async () => {
    const created = (await (await adminApi(core, admin, 'POST', `/people/${bob.personId}/invites`, {})).json()) as { id: string };
    expect((await adminApi(core, admin, 'POST', `/invites/${created.id}/revoke`, {})).status).toBe(200);
    await disableBob();
    expect((await adminApi(core, admin, 'DELETE', `/people/${bob.personId}`)).status).toBe(200);
    const entries = ((await (await adminApi(core, admin, 'GET', '/audit')).json()) as { entries: { action: string; targetDeleted: boolean }[] }).entries;
    expect(entries.find((e) => e.action === 'invite.revoke')).toMatchObject({ targetDeleted: true });
  });

  it('refuses a person who is not disabled, and the admin', async () => {
    for (const id of [bob.personId, admin.personId]) {
      const res = await adminApi(core, admin, 'DELETE', `/people/${id}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_body', reason: 'person_not_disabled' });
      expect(await people.getPerson(core.svc, id)).not.toBeNull();
    }
    expect(await people.deletePerson(core.svc, bob.personId, admin.personId)).toBe(false);
    expect(await people.deletePerson(core.svc, admin.personId, admin.personId).catch((e: Error) => e.message)).toMatch(/last admin/);
    expect(await people.getPerson(core.svc, admin.personId)).not.toBeNull();
    expect(await queryRows("SELECT 1 FROM hk_audit WHERE action = 'person.delete'")).toEqual([]);
  });

  it('answers 404 for an unknown person', async () => {
    expect((await adminApi(core, admin, 'DELETE', '/people/nobody')).status).toBe(404);
  });

  it('needs a passkey confirmation from the last few minutes, checked on the server', async () => {
    await disableBob();
    core.clock.advance(FRESH_ASSERTION_MS + 1);
    expect(FRESH_ASSERTION_MS + 1).toBeLessThan(STEPUP_WINDOW_MS);
    expect((await adminApi(core, admin, 'GET', '/people')).status).toBe(200);
    const stale = await adminApi(core, admin, 'DELETE', `/people/${bob.personId}`);
    expect(stale.status).toBe(403);
    expect(await stale.json()).toMatchObject({ error: 'stepup_required', reason: 'fresh' });
    const without = await core.request(`/api/admin/people/${bob.personId}`, { method: 'DELETE', headers: { ...cookieHeader(admin.token), Origin: ORIGIN } });
    expect(without.status).toBe(403);
    expect(await people.getPerson(core.svc, bob.personId)).not.toBeNull();

    admin.stepup = await stepUp(core, admin.token, admin.passkey);
    expect((await adminApi(core, admin, 'DELETE', `/people/${bob.personId}`)).status).toBe(200);
    expect(await people.getPerson(core.svc, bob.personId)).toBeNull();
  });

  it('does nothing when the person was enabled again in between', async () => {
    await disableBob();
    await people.enablePerson(core.svc, bob.personId);
    expect(await people.deletePerson(core.svc, bob.personId, admin.personId)).toBe(false);
    expect(await people.getPerson(core.svc, bob.personId)).not.toBeNull();
    expect(await queryRows("SELECT 1 FROM hk_audit WHERE action = 'person.delete'")).toEqual([]);
  });

  it("closes the person's open sockets and keeps them out", async () => {
    const socket = await core.live.connect(bob);
    // Disabled behind the API's back, so only the delete closes the socket.
    await people.disablePerson(core.svc, bob.personId);
    expect(socket.closed).toBeNull();
    expect((await adminApi(core, admin, 'DELETE', `/people/${bob.personId}`)).status).toBe(200);
    expect(socket.closed).toMatchObject({ code: 4000 });
    await expect(core.live.connect(bob)).rejects.toMatchObject({ status: 401 });
    expect((await core.request('/api/me', { headers: cookieHeader(bob.token) })).status).toBe(401);
  });

  it('ends a view-as of the person', async () => {
    await disableBob();
    await core.svc.db.orm.update(hkSession).set({ viewAsPersonId: bob.personId }).where(eq(hkSession.personId, admin.personId));
    expect((await adminApi(core, admin, 'DELETE', `/people/${bob.personId}`)).status).toBe(200);
    const session = await core.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, admin.personId)).get();
    expect(session!.viewAsPersonId).toBeNull();
    expect(await queryRows("SELECT actor_person_id AS actor, target, detail FROM hk_audit WHERE action = 'view_as.exit'")).toEqual([
      { actor: admin.personId, target: bob.personId, detail: '{"via":"delete"}' },
    ]);
    const me = (await (await core.request('/api/me', { headers: cookieHeader(admin.token) })).json()) as { person: { name: string }; viewAs?: unknown };
    expect(me.person.name).toBe('Alice');
    expect(me.viewAs ?? null).toBeNull();
  });

  it('enforces the foreign keys of the framework tables', async () => {
    await expect(execute("INSERT INTO hk_session (id, person_id, token_hash, created_at, last_seen_at, expires_at, created_via) VALUES ('s', 'nobody', 'h', 0, 0, 1, 'invite')")).rejects.toThrow(
      /FOREIGN KEY/i,
    );
    expect(await core.svc.db.orm.select().from(hkPerson).where(eq(hkPerson.id, 'nobody')).get()).toBeUndefined();
  });
});
