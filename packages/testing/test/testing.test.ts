import type { HousekeyModule } from '@housekey/core';
import { adminApi, cookieHeader, joinAs, makeAdmin, makeCore, ORIGIN } from '@housekey/testing';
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

  it('captures published events and runs a source against a test socket', async () => {
    const ticker: HousekeyModule = {
      id: 'ticker',
      permissions: [{ id: 'ticker.read', description: 'Read it.' }],
      migrations: [],
      live: {
        topics: [{ id: 'ticker.now', permission: 'ticker.read' }],
        async source(ctx) {
          ctx.publish('ticker.now', { n: 1 }, { key: 'clock' });
          await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve()));
        },
      },
      routes(r) {
        r.post('/', { permission: 'ticker.read' }, (c) => {
          c.publish('ticker.now', { poked: true }, { to: [c.person.id] });
          return c.json({ ok: true });
        });
      },
    };
    const core = await makeCore({ modules: [ticker] });
    const alice = await joinAs(core, 'Alice', { permissions: ['ticker.read'] });
    const socket = await core.live.connect(alice);
    socket.subscribe('ticker.now');
    expect(await socket.waitFor((f) => typeof f === 'object' && 'key' in f)).toEqual({ topic: 'ticker.now', key: 'clock', data: { n: 1 } });
    expect(core.live.running('ticker')).toBe(true);
    await core.request('/api/ticker', { method: 'POST', headers: { ...cookieHeader(alice.token), Origin: ORIGIN } });
    expect(core.published).toEqual([{ topic: 'ticker.now', data: { poked: true }, to: [alice.personId] }]);
    expect(socket.frames.at(-1)).toEqual({ topic: 'ticker.now', data: { poked: true } });
    core.live.close();
    expect(core.live.running('ticker')).toBe(false);
    expect(socket.closed).toEqual({ code: 1001, reason: 'shutting down' });
  });

  it('runs the source timers on the test clock', async () => {
    let runs = 0;
    const flaky: HousekeyModule = {
      id: 'flaky',
      permissions: [],
      migrations: [],
      live: {
        topics: [{ id: 'flaky.state', permission: 'signed-in' }],
        async source(ctx) {
          runs++;
          if (runs === 1) throw new Error('connection lost');
          await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve()));
        },
      },
      routes() {},
    };
    const core = await makeCore({ modules: [flaky] });
    const error = console.error;
    console.error = () => {};
    try {
      const socket = await core.live.connect(await joinAs(core, 'Alice'));
      socket.subscribe('flaky.state');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(runs).toBe(1);
      core.clock.advance(1_000);
      expect(runs).toBe(2);
      socket.close();
      core.clock.advance(59_999);
      expect(core.live.running('flaky')).toBe(true);
      core.clock.advance(1);
      expect(core.live.running('flaky')).toBe(false);
    } finally {
      console.error = error;
      core.live.close();
    }
  });

  it('captures notifications: recipients, payload, and what a device receives', async () => {
    const doorbell: HousekeyModule = {
      id: 'doorbell',
      permissions: [{ id: 'doorbell.hear', description: 'Hear the doorbell.' }],
      migrations: [],
      routes(r) {
        r.post('/ring', { permission: 'signed-in' }, async (c) => c.json(await c.notify({ title: 'Ding dong', tag: 'door', to: { permissions: ['doorbell.hear'] } })));
      },
    };
    const core = await makeCore({ modules: [doorbell] });
    const alice = await joinAs(core, 'Alice', { permissions: ['doorbell.hear'] });
    const bob = await joinAs(core, 'Bob');
    const phone = await core.push.subscribe(alice);
    await core.push.subscribe(bob);
    const res = await core.request('/api/doorbell/ring', { method: 'POST', headers: { ...cookieHeader(bob.token), Origin: ORIGIN } });
    expect(await res.json()).toEqual({ sent: 1, dropped: 0 });
    expect(core.notified).toEqual([
      expect.objectContaining({
        module: 'doorbell',
        notification: expect.objectContaining({ title: 'Ding dong', tag: 'door' }),
        deliveries: [expect.objectContaining({ personId: alice.personId, outcome: 201, payload: { title: 'Ding dong', body: '', url: '/', tag: 'door' } })],
        result: { sent: 1, dropped: 0 },
      }),
    ]);
    expect(await phone.received()).toEqual([{ title: 'Ding dong', body: '', url: '/', tag: 'door' }]);
    core.push.answer(410);
    await core.request('/api/doorbell/ring', { method: 'POST', headers: { ...cookieHeader(bob.token), Origin: ORIGIN } });
    expect(core.notified.at(-1)?.result).toEqual({ sent: 0, dropped: 1 });
  });
});
