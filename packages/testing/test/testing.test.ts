import type { HousekeyModule } from '@housekey/core';
import { adminApi, cookieHeader, joinAs, makeAdmin, makeCore } from '@housekey/testing';
import { describe, expect, it } from 'vitest';

const echo: HousekeyModule = {
  id: 'echo',
  permissions: [{ id: 'echo.use', description: 'Use it.' }],
  migrations: [],
  routes(r) {
    r.get('/', { permission: 'echo.use' }, (c) => c.json(c.person));
  },
};

describe('@housekey/testing', () => {
  it('joins people with the permissions and settings a test gives them', async () => {
    const core = await makeCore({ modules: [echo] });
    const alice = await joinAs(core, 'Alice', { permissions: ['echo.use'], settings: { simpleMode: true } });
    const bob = await joinAs(core, 'Bob');
    const answer = await core.request('/api/echo', { headers: cookieHeader(alice.token) });
    expect(await answer.json()).toEqual({ id: alice.personId, name: 'Alice', permissions: ['echo.use'], settings: { simpleMode: true } });
    expect((await core.request('/api/echo', { headers: cookieHeader(bob.token) })).status).toBe(403);
  });

  it('empties the database for every instance and signs in an admin', async () => {
    await joinAs(await makeCore(), 'Alice');
    const core = await makeCore();
    const admin = await makeAdmin(core);
    const people = (await (await adminApi(core, admin, 'GET', '/people')).json()) as { people: { name: string }[] };
    expect(people.people.map((p) => p.name)).toEqual(['Admin']);
  });
});
