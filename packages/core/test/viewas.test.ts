import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { ADMIN_PAGE_HEADER, hkAudit, hkSession, people, STEPUP_WINDOW_MS } from '@housekey/core/internal';
import { apps } from '../../../test/generated/registry';
import { adminApi, makeAdmin, stepUp, stepUpResponse, type TestAdmin } from '../../../test/support/admin';
import { cookieHeader, joinAs, makeCore, ORIGIN, type TestCore } from '../../../test/support/helpers';

const NAVIGATE = { 'Sec-Fetch-Mode': 'navigate', Accept: 'text/html' };

let core: TestCore;
let admin: TestAdmin;
let bob: { personId: string; token: string };

beforeEach(async () => {
  core = await makeCore({ apps });
  admin = await makeAdmin(core, 'Alice');
  bob = await joinAs(core, 'Bob');
  await people.setPersonApp(core.svc, bob.personId, 'hello');
  await people.setPersonSettings(core.svc, bob.personId, { big: true });
  expect((await adminApi(core, admin, 'POST', '/view-as', { personId: bob.personId })).status).toBe(200);
});

function asAdmin(path: string, init: RequestInit = {}) {
  return core.request(path, { ...init, headers: { Origin: ORIGIN, ...cookieHeader(admin.token), ...(init.headers as Record<string, string>) } });
}

describe('view-as', () => {
  it('resolves /api/me to the viewed person', async () => {
    const me = await asAdmin('/api/me');
    expect(await me.json()).toEqual({
      person: { id: bob.personId, name: 'Bob' },
      permissions: [],
      settings: { big: true },
      app: { id: 'hello', version: apps.find((a) => a.id === 'hello')!.version },
      locale: 'en',
      viewAs: { adminName: 'Alice' },
    });
  });

  it("serves the viewed person's app document, marked as view-as", async () => {
    const res = await asAdmin('/', { headers: NAVIGATE });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Hk-View-As')).toBe('1');
    expect(res.headers.get('X-Hk-App')).toBe('hello');
    expect(await res.text()).toContain('data-view-as="1"');
    const deep = await asAdmin('/apps/hello/some/route', { headers: NAVIGATE });
    expect(deep.headers.get('X-Hk-View-As')).toBe('1');
  });

  it('refuses every non-GET outside the admin API with view_as_read_only', async () => {
    for (const [method, path] of [
      ['POST', '/api/me/pair-code'],
      ['POST', '/api/notes'],
      ['PUT', '/api/modules/anything'],
      ['DELETE', '/apps/hello/x'],
      ['POST', '/pair'],
    ] as const) {
      const res = await asAdmin(path, { method });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json()).toEqual({ error: 'view_as_read_only' });
    }
  });

  it('refuses the step-up ceremony while it lasts', async () => {
    const res = await stepUpResponse(core, admin.token, admin.passkey);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'view_as_read_only' });
  });

  it('keeps the admin API usable and ends there with the step-up token', async () => {
    expect((await adminApi(core, admin, 'GET', '/state').then((r) => r.json()))).toMatchObject({ viewAs: { personId: bob.personId, name: 'Bob' } });
    expect((await adminApi(core, admin, 'DELETE', '/view-as')).status).toBe(200);
    expect(((await (await asAdmin('/api/me')).json()) as { person: { name: string } }).person.name).toBe('Alice');
    expect((await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'view_as.exit'))).length).toBe(1);
  });

  it('cannot be ended from the viewed tab, which has the cookie but not the admin page nonce', async () => {
    const before = await core.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, admin.personId)).get();
    const res = await asAdmin('/api/me/view-as/exit', { method: 'POST' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden', message: 'Stop viewing from the admin section' });
    expect(((await (await asAdmin('/api/me')).json()) as { person: { name: string } }).person.name).toBe('Bob');
    expect(await core.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, admin.personId)).get()).toEqual(before);
    expect(await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'view_as.exit'))).toHaveLength(0);
    // A step-up token alone (found in storage, say) doesn't help either.
    expect((await asAdmin('/api/me/view-as/exit', { method: 'POST', headers: { 'X-HK-Stepup': admin.stepup } })).status).toBe(403);
    expect((await asAdmin('/api/admin/view-as', { method: 'DELETE', headers: { 'X-HK-Stepup': admin.stepup } })).status).toBe(403);
    expect(((await (await asAdmin('/api/me')).json()) as { person: { name: string } }).person.name).toBe('Bob');
  });

  it('can be ended from the admin page without a step-up, which keeps the step-up', async () => {
    const res = await asAdmin('/api/me/view-as/exit', { method: 'POST', headers: { [ADMIN_PAGE_HEADER]: admin.nonce } });
    expect(res.status).toBe(204);
    const me = (await (await asAdmin('/api/me')).json()) as { person: { name: string }; viewAs: unknown };
    expect(me).toMatchObject({ person: { name: 'Alice' }, viewAs: null });
    expect((await adminApi(core, admin, 'GET', '/state')).status).toBe(200);
    const exit = await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'view_as.exit')).get();
    expect(exit).toMatchObject({ target: bob.personId });
    expect(JSON.parse(exit!.detail)).toEqual({ via: 'admin' });
  });

  it('stays read-only after the step-up lapses', async () => {
    core.clock.advance(STEPUP_WINDOW_MS);
    expect(((await (await asAdmin('/api/me')).json()) as { person: { name: string } }).person.name).toBe('Bob');
    const pair = await asAdmin('/api/me/pair-code', { method: 'POST' });
    expect(pair.status).toBe(403);
    expect(await pair.json()).toEqual({ error: 'view_as_read_only' });
    const ceremony = await stepUpResponse(core, admin.token, admin.passkey);
    expect(ceremony.status).toBe(403);
    expect(await ceremony.json()).toMatchObject({ error: 'view_as_read_only' });
    expect((await asAdmin('/', { headers: NAVIGATE })).headers.get('X-Hk-View-As')).toBe('1');

    expect((await asAdmin('/api/me/view-as/exit', { method: 'POST', headers: { [ADMIN_PAGE_HEADER]: admin.nonce } })).status).toBe(204);
    admin.stepup = await stepUp(core, admin.token, admin.passkey);
    expect(((await (await asAdmin('/api/me')).json()) as { viewAs: unknown }).viewAs).toBeNull();
    expect((await adminApi(core, admin, 'GET', '/state')).status).toBe(200);
  });

  it('refuses sign-out from the viewed tab, so the admin stays signed in and keeps viewing', async () => {
    const res = await asAdmin('/api/me/signout', { method: 'POST' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'view_as_read_only' });
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(res.headers.get('Clear-Site-Data')).toBeNull();
    const me = await asAdmin('/api/me');
    expect(((await me.json()) as { person: { name: string } }).person.name).toBe('Bob');
    expect((await adminApi(core, admin, 'GET', '/state')).status).toBe(200);
    expect((await adminApi(core, admin, 'DELETE', '/view-as')).status).toBe(200);
    expect((await asAdmin('/api/me/signout', { method: 'POST' })).headers.get('Set-Cookie')).toContain('Max-Age=0');
  });

  it('switching to another person records the end of the first', async () => {
    const carol = await joinAs(core, 'Carol');
    await people.setPersonApp(core.svc, carol.personId, 'hello');
    expect((await adminApi(core, admin, 'POST', '/view-as', { personId: carol.personId })).status).toBe(200);
    const rows = await core.svc.db.orm.select().from(hkAudit);
    expect(rows.filter((r) => r.action === 'view_as.start').map((r) => r.target)).toEqual([bob.personId, carol.personId]);
    expect(rows.filter((r) => r.action === 'view_as.exit').map((r) => r.target)).toEqual([bob.personId]);
    expect(((await (await asAdmin('/api/me')).json()) as { person: { name: string } }).person.name).toBe('Carol');
  });

  it('shows a notice with a way back on the no-app page', async () => {
    await people.setPersonApp(core.svc, bob.personId, null);
    const res = await asAdmin('/', { headers: NAVIGATE });
    const body = await res.text();
    expect(body).toContain('Viewing as Bob (read-only)');
    expect(body).toContain('<a href="/admin/">');
  });

  it('does not start for yourself, an unknown or a disabled person', async () => {
    expect((await adminApi(core, admin, 'POST', '/view-as', { personId: admin.personId })).status).toBe(400);
    expect((await adminApi(core, admin, 'POST', '/view-as', { personId: 'nobody' })).status).toBe(400);
    await adminApi(core, admin, 'DELETE', '/view-as');
    const carol = await joinAs(core, 'Carol');
    await adminApi(core, admin, 'POST', `/people/${carol.personId}/disable`, {});
    expect((await adminApi(core, admin, 'POST', '/view-as', { personId: carol.personId })).status).toBe(400);
  });

  it('ends when the viewed person is disabled', async () => {
    expect((await adminApi(core, admin, 'POST', `/people/${bob.personId}/disable`, {})).status).toBe(200);
    const session = await core.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, admin.personId)).get();
    expect(session!.viewAsPersonId).toBeNull();
    expect(((await (await asAdmin('/api/me')).json()) as { person: { name: string } }).person.name).toBe('Alice');
    expect((await adminApi(core, admin, 'GET', '/state')).status).toBe(200);
  });

  it('is audited', async () => {
    const start = await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'view_as.start')).get();
    expect(start).toMatchObject({ actorPersonId: admin.personId, target: bob.personId });
  });
});
