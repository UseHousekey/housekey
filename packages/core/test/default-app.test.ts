import { describe, expect, it } from 'vitest';
import { AppRegistry, invites, people } from '@housekey/core/internal';
import { apps } from '../../../test/generated/registry';
import { adminApi, makeAdmin } from '../../../test/support/admin';
import { cookieHeader, joinAs, makeCore, postJoin, sessionTokenFrom, type TestCore } from '../../../test/support/helpers';

const NAVIGATE = { 'Sec-Fetch-Mode': 'navigate', Accept: 'text/html' };
const hello = apps.find((a) => a.id === 'hello')!;
const second = apps.find((a) => a.id === 'second')!;

async function meApp(core: TestCore, token: string): Promise<{ id: string; version: string } | null> {
  const res = await core.request('/api/me', { headers: cookieHeader(token) });
  return ((await res.json()) as { app: { id: string; version: string } | null }).app;
}

async function documentApp(core: TestCore, token: string, path = '/'): Promise<string | null> {
  const res = await core.request(path, { headers: { ...NAVIGATE, ...cookieHeader(token) }, redirect: 'manual' });
  if (res.status !== 200) return null;
  return /data-app="([^"]+)"/.exec(await res.text())?.[1] ?? null;
}

describe('app registry default', () => {
  it('is the only app, the marked app, or none', () => {
    expect(new AppRegistry([hello]).defaultId()).toBe('hello');
    expect(new AppRegistry([hello, second]).defaultId()).toBeNull();
    expect(new AppRegistry([hello, { ...second, default: true }]).defaultId()).toBe('second');
    expect(new AppRegistry([{ ...hello, default: true }]).defaultId()).toBe('hello');
    expect(new AppRegistry([]).defaultId()).toBeNull();
  });

  it('rejects two default apps', () => {
    expect(() => new AppRegistry([{ ...hello, default: true }, { ...second, default: true }])).toThrow(/more than one default app/);
  });

  it('resolves a known assignment, else the default', () => {
    const registry = new AppRegistry([hello, { ...second, default: true }]);
    expect(registry.resolve('hello')?.id).toBe('hello');
    expect(registry.resolve(null)?.id).toBe('second');
    expect(registry.resolve('removed-app')?.id).toBe('second');
    expect(new AppRegistry([hello, second]).resolve(null)).toBeNull();
  });
});

describe('one app installed', () => {
  it('gives everyone the app without an assignment: invite, join, document, /api/me, manifest', async () => {
    const core = await makeCore({ apps: [hello] });
    const person = await people.createPerson(core.svc, { name: 'Grandma' });
    expect(person.appId).toBeNull();
    const invite = await invites.createInvite(core.svc, person.id);

    const joinPage = await (await core.request(`/join/${invite.token}`)).text();
    expect(joinPage).toContain('/_hk/theme/hello.css');

    const joined = await postJoin(core, invite.token);
    expect(joined.status).toBe(303);
    const token = sessionTokenFrom(joined);

    const home = await core.request('/', { headers: { ...NAVIGATE, ...cookieHeader(token) } });
    const body = await home.text();
    expect(home.headers.get('X-Hk-App')).toBe('hello');
    expect(body).toContain(`<link rel="manifest" href="/manifest/hello.webmanifest?v=${hello.version}">`);
    expect(await documentApp(core, token, '/apps/hello/some/route')).toBe('hello');
    expect(await meApp(core, token)).toEqual({ id: 'hello', version: hello.version });

    const manifest = (await (await core.request('/manifest/hello.webmanifest')).json()) as { id: string; name: string };
    expect(manifest).toMatchObject({ id: '/', name: hello.name });
  });

  it('serves the app to someone assigned to an app that is no longer in the build', async () => {
    const core = await makeCore({ apps: [hello] });
    const { personId, token } = await joinAs(core, 'Bob');
    await people.setPersonApp(core.svc, personId, 'removed-app');
    expect(await documentApp(core, token)).toBe('hello');
    expect((await meApp(core, token))?.id).toBe('hello');
  });

  it('serves the app to an admin viewing as someone without an assignment', async () => {
    const core = await makeCore({ apps: [hello] });
    const admin = await makeAdmin(core, 'Alice');
    const grandma = await people.createPerson(core.svc, { name: 'Grandma' });
    expect((await adminApi(core, admin, 'POST', '/view-as', { personId: grandma.id })).status).toBe(200);
    const res = await core.request('/', { headers: { ...NAVIGATE, ...cookieHeader(admin.token) } });
    expect(res.headers.get('X-Hk-View-As')).toBe('1');
    expect(res.headers.get('X-Hk-App')).toBe('hello');
  });

  it('tells the admin section which app is the default and what each person gets', async () => {
    const core = await makeCore({ apps: [hello] });
    const admin = await makeAdmin(core, 'Alice');
    const grandma = await people.createPerson(core.svc, { name: 'Grandma' });
    const state = (await (await adminApi(core, admin, 'GET', '/state')).json()) as { apps: { id: string }[]; defaultAppId: string | null };
    expect(state.apps.map((a) => a.id)).toEqual(['hello']);
    expect(state.defaultAppId).toBe('hello');
    const list = (await (await adminApi(core, admin, 'GET', '/people')).json()) as { people: { name: string; appId: string | null; effectiveAppId: string | null }[] };
    expect(list.people.map((p) => [p.name, p.appId, p.effectiveAppId]).sort()).toEqual([
      ['Alice', null, 'hello'],
      ['Grandma', null, 'hello'],
    ]);
    const detail = (await (await adminApi(core, admin, 'GET', `/people/${grandma.id}`)).json()) as { effectiveAppId: string | null };
    expect(detail.effectiveAppId).toBe('hello');
  });
});

describe('several apps', () => {
  it('without a default, people without an assignment get the no-app page', async () => {
    const core = await makeCore({ apps: [hello, second] });
    const { token } = await joinAs(core, 'Eve');
    const res = await core.request('/', { headers: { ...NAVIGATE, ...cookieHeader(token) } });
    expect(await res.text()).toContain('No app has been assigned to you yet');
    expect(await meApp(core, token)).toBeNull();
  });

  it('with a default, an assignment wins and everyone else gets the default', async () => {
    const core = await makeCore({ apps: [hello, { ...second, default: true }] });
    const assigned = await joinAs(core, 'Alice');
    await people.setPersonApp(core.svc, assigned.personId, 'hello');
    const unassigned = await joinAs(core, 'Bob');
    const removed = await joinAs(core, 'Carol');
    await people.setPersonApp(core.svc, removed.personId, 'removed-app');

    expect(await documentApp(core, assigned.token)).toBe('hello');
    expect(await documentApp(core, unassigned.token)).toBe('second');
    expect(await documentApp(core, removed.token)).toBe('second');
    expect((await meApp(core, unassigned.token))?.id).toBe('second');
    // The default app's paths are the unassigned person's own; another app's paths still redirect.
    expect(await documentApp(core, unassigned.token, '/apps/second/x')).toBe('second');
    const other = await core.request('/apps/hello/', { headers: { ...NAVIGATE, ...cookieHeader(unassigned.token) }, redirect: 'manual' });
    expect(other.status).toBe(302);
  });

  it('reports the configured default to the admin section', async () => {
    const core = await makeCore({ apps: [hello, { ...second, default: true }] });
    const admin = await makeAdmin(core, 'Alice');
    const state = (await (await adminApi(core, admin, 'GET', '/state')).json()) as { defaultAppId: string | null };
    expect(state.defaultAppId).toBe('second');
    expect((await adminApi(core, admin, 'PATCH', `/people/${admin.personId}`, { appId: 'hello' })).status).toBe(200);
    const detail = (await (await adminApi(core, admin, 'GET', `/people/${admin.personId}`)).json()) as { person: { appId: string }; effectiveAppId: string };
    expect([detail.person.appId, detail.effectiveAppId]).toEqual(['hello', 'hello']);
  });
});
