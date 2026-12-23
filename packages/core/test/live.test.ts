import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  createLiveHub,
  hkSession,
  LIVE_LIMITS,
  ModuleError,
  remoteModule,
  validateModules,
  invites,
  people,
  type HousekeyModule,
  type LiveSocket,
  type LiveSourceContext,
  type LiveTimers,
} from '@housekey/core/internal';
import { adminApi, makeAdmin } from '../../testing/src/admin';
import { cookieHeader, execute, joinAs, makeCore, ORIGIN, postJoin, type LiveFrame, type TestCore, type TestLiveSocket } from '../../testing/src/helpers';

const UPGRADE = { Upgrade: 'websocket', Connection: 'Upgrade' };

/** A module with a route that publishes, a per-person topic and a signed-in topic. */
function board(source?: (ctx: LiveSourceContext) => Promise<void>, secrets?: HousekeyModule['secrets']): HousekeyModule {
  return {
    id: 'board',
    permissions: [
      { id: 'board.read', description: 'Read the board' },
      { id: 'board.write', description: 'Write on the board' },
    ],
    migrations: [],
    ...(secrets ? { secrets } : {}),
    live: {
      topics: [
        { id: 'board.changes', permission: 'board.read', description: 'Changes to the board' },
        { id: 'board.hello', permission: 'signed-in' },
      ],
      ...(source ? { source } : {}),
    },
    routes(r) {
      r.post('/', { permission: 'board.write' }, async (c) => {
        const body = await c.readJson<{ data?: unknown; to?: string[]; topic?: string }>({ maxBytes: 200_000 });
        c.publish(body.topic ?? 'board.changes', body.data ?? null, body.to ? { to: body.to } : undefined);
        return c.json({ ok: true });
      });
      r.get('/peek', { permission: 'signed-in' }, (c) => {
        c.publish('board.changes', { peek: true });
        return c.json({ viewAs: c.viewAs });
      });
    },
  };
}

let core: TestCore;

afterEach(() => core?.live.close());

function post(token: string, body: unknown): Promise<Response> {
  return core.request('/api/board', {
    method: 'POST',
    headers: { ...cookieHeader(token), Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const dataFrames = (socket: TestLiveSocket) => socket.frames.filter((f): f is Extract<LiveFrame, { data: unknown }> => typeof f === 'object' && 'data' in f);

describe('the upgrade', () => {
  beforeEach(async () => {
    core = await makeCore({ modules: [board()] });
  });

  it('answers 401 without a session, before any upgrade', async () => {
    const res = await core.request('/api/hk/live', { headers: { ...UPGRADE, Origin: ORIGIN } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthenticated' });
    await expect(core.live.connect({ token: 'x'.repeat(43) })).rejects.toMatchObject({ status: 401 });
  });

  it('answers 403 without an Origin or with another one', async () => {
    const alice = await joinAs(core, 'Alice');
    for (const origin of [undefined, 'https://evil.example', 'null', 'http://hk.test']) {
      const headers: Record<string, string> = { ...UPGRADE, ...cookieHeader(alice.token) };
      if (origin) headers.Origin = origin;
      const res = await core.request('/api/hk/live', { headers });
      expect(res.status, String(origin)).toBe(403);
      expect(await res.json()).toEqual({ error: 'bad_origin' });
    }
    await expect(core.live.connect(alice, { origin: 'https://evil.example' })).rejects.toMatchObject({ status: 403 });
  });

  it('answers 426 to a request that is not an upgrade', async () => {
    const alice = await joinAs(core, 'Alice');
    const res = await core.request('/api/hk/live', { headers: { ...cookieHeader(alice.token), Origin: ORIGIN } });
    expect(res.status).toBe(426);
    expect(await res.json()).toEqual({ error: 'upgrade_required', message: 'Connect with a WebSocket' });
  });

  it('answers 401 for a revoked session', async () => {
    const alice = await joinAs(core, 'Alice');
    await core.svc.db.orm.update(hkSession).set({ revokedAt: core.clock.now }).where(eq(hkSession.personId, alice.personId));
    await expect(core.live.connect(alice)).rejects.toMatchObject({ status: 401 });
    // The cookie stays for the /api/me the page sends next, which then says it was revoked and removes it.
    const res = await core.request('/api/hk/live', { headers: { ...UPGRADE, ...cookieHeader(alice.token), Origin: ORIGIN } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'revoked' });
    expect(res.headers.get('Set-Cookie')).toBeNull();
    const meRes = await core.request('/api/me', { headers: cookieHeader(alice.token) });
    expect(await meRes.json()).toEqual({ error: 'revoked' });
    expect(meRes.headers.get('Set-Cookie')).toMatch(/Max-Age=0/);
  });

  it('answers 503 live_unavailable where the platform has no live updates, and publish does nothing', async () => {
    core = await makeCore({ modules: [board()], live: false });
    const alice = await joinAs(core, 'Alice', { permissions: ['board.read', 'board.write'] });
    const res = await core.request('/api/hk/live', { headers: { ...UPGRADE, ...cookieHeader(alice.token), Origin: ORIGIN } });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'live_unavailable' });
    expect((await post(alice.token, { data: 1 })).status).toBe(200);
    expect(core.published).toEqual([]);
  });
});

describe('subscribing and publishing', () => {
  beforeEach(async () => {
    core = await makeCore({ modules: [board()] });
  });

  it('checks the topic permission on subscribe', async () => {
    const rita = await joinAs(core, 'Rita');
    const socket = await core.live.connect(rita);
    socket.subscribe('board.changes', 'board.hello', 'board.nothing', 'other.topic');
    expect(socket.frames).toEqual([
      { topic: 'board.changes', error: 'forbidden' },
      { topic: 'board.nothing', error: 'unknown_topic' },
      { topic: 'other.topic', error: 'unknown_topic' },
      { topic: 'board.hello', reset: true },
    ]);
    expect(socket.closed).toBeNull();
  });

  it('delivers route events to subscribers with the permission, and only to `to` when given', async () => {
    const alice = await joinAs(core, 'Alice', { permissions: ['board.read', 'board.write'] });
    const bob = await joinAs(core, 'Bob', { permissions: ['board.read'] });
    const eve = await joinAs(core, 'Eve');
    const [a, b, e] = await Promise.all([core.live.connect(alice), core.live.connect(bob), core.live.connect(eve)]);
    for (const s of [a, b, e]) s.subscribe('board.changes', 'board.hello');

    expect((await post(alice.token, { data: { id: 1 } })).status).toBe(200);
    expect(dataFrames(a)).toEqual([{ topic: 'board.changes', data: { id: 1 } }]);
    expect(dataFrames(b)).toEqual([{ topic: 'board.changes', data: { id: 1 } }]);
    expect(dataFrames(e)).toEqual([]);

    await post(alice.token, { data: { id: 2 }, to: [alice.personId] });
    expect(dataFrames(a).at(-1)).toEqual({ topic: 'board.changes', data: { id: 2 } });
    expect(dataFrames(b)).toHaveLength(1);

    // Eve is named, but lacks board.read.
    await post(alice.token, { data: { id: 3 }, to: [eve.personId, bob.personId] });
    expect(dataFrames(e)).toEqual([]);
    expect(dataFrames(b).at(-1)).toEqual({ topic: 'board.changes', data: { id: 3 } });
    expect(dataFrames(a)).toHaveLength(2);

    await post(alice.token, { topic: 'board.hello', data: 'hi' });
    expect(dataFrames(e)).toEqual([{ topic: 'board.hello', data: 'hi' }]);
    expect(core.published.map((p) => p.data)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }, 'hi']);
    expect(core.published[2]).toEqual({ topic: 'board.changes', data: { id: 3 }, to: [eve.personId, bob.personId] });
  });

  it('stops delivering after unsubscribe and after the socket closes', async () => {
    const alice = await joinAs(core, 'Alice', { permissions: ['board.read', 'board.write'] });
    const one = await core.live.connect(alice);
    const two = await core.live.connect(alice);
    one.subscribe('board.changes');
    two.subscribe('board.changes');
    one.unsubscribe('board.changes');
    two.close();
    await post(alice.token, { data: 1 });
    expect(dataFrames(one)).toEqual([]);
    expect(dataFrames(two)).toEqual([]);
  });

  it('refuses an undeclared topic in the route, and logs and drops data over 64 KB without failing the write', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alice = await joinAs(core, 'Alice', { permissions: ['board.read', 'board.write'] });
    expect((await post(alice.token, { topic: 'board.other', data: 1 })).status).toBe(500);
    expect(String(error.mock.calls[0]?.[1])).toContain('declares no live topic "board.other"');
    expect((await post(alice.token, { data: 'x'.repeat(LIVE_LIMITS.messageBytes) })).status).toBe(200);
    expect(error.mock.calls[1]).toEqual(['housekey: module board: live message to board.changes dropped:', 'live data is larger than 65536 bytes as JSON']);
    expect((await post(alice.token, { data: 'x'.repeat(LIVE_LIMITS.messageBytes - 2) })).status).toBe(200);
    expect(core.published).toHaveLength(1);
    error.mockRestore();
  });

  it('answers ping with pong', async () => {
    const alice = await joinAs(core, 'Alice');
    const socket = await core.live.connect(alice);
    socket.send('ping');
    expect(socket.frames).toEqual(['pong']);
  });

  it('closes on a frame that is not part of the protocol', async () => {
    const alice = await joinAs(core, 'Alice');
    const socket = await core.live.connect(alice);
    socket.send('{"subscribe":"board.hello"}');
    expect(socket.closed).toEqual({ code: 1008, reason: 'unknown frame' });
  });
});

describe('view-as', () => {
  it('gives the socket the viewed person, and publish does nothing while viewing', async () => {
    core = await makeCore({ modules: [board()] });
    const admin = await makeAdmin(core, 'Alice');
    const bob = await joinAs(core, 'Bob', { permissions: ['board.read', 'board.write'] });
    expect((await adminApi(core, admin, 'POST', '/view-as', { personId: bob.personId })).status).toBe(200);

    const viewing = await core.live.connect(admin);
    viewing.subscribe('board.changes');
    expect(viewing.frames).toEqual([{ topic: 'board.changes', reset: true }]);

    await post(bob.token, { data: 'for bob', to: [bob.personId] });
    expect(dataFrames(viewing)).toEqual([{ topic: 'board.changes', data: 'for bob' }]);

    const peek = await core.request('/api/board/peek', { headers: cookieHeader(admin.token) });
    expect(await peek.json()).toEqual({ viewAs: true });
    expect(core.published).toHaveLength(1);
    expect(dataFrames(viewing)).toHaveLength(1);
  });
});

describe('limits', () => {
  beforeEach(async () => {
    core = await makeCore({ modules: [board()] });
  });

  it('allows 8 sockets per session and closes a ninth with 4429', async () => {
    const alice = await joinAs(core, 'Alice');
    const sockets = await Promise.all(Array.from({ length: 9 }, () => core.live.connect(alice)));
    expect(sockets.slice(0, 8).every((s) => s.closed === null)).toBe(true);
    expect(sockets[8]!.closed).toEqual({ code: 4429, reason: 'too many sockets' });
    const other = await core.live.connect(await joinAs(core, 'Bob'));
    expect(other.closed).toBeNull();
  });

  it('closes with 4429 past 32 topics', async () => {
    const many: HousekeyModule = {
      id: 'many',
      permissions: [],
      migrations: [],
      live: { topics: Array.from({ length: 33 }, (_, i) => ({ id: `many.t${i}`, permission: 'signed-in' })) },
      routes() {},
    };
    core = await makeCore({ modules: [many] });
    const socket = await core.live.connect(await joinAs(core, 'Alice'));
    for (let i = 0; i < 16; i++) socket.subscribe(`many.t${2 * i}`, `many.t${2 * i + 1}`);
    expect(socket.closed).toBeNull();
    socket.subscribe('many.t0');
    expect(socket.closed).toBeNull();
    socket.subscribe('many.t32');
    expect(socket.closed).toEqual({ code: 4429, reason: 'too many topics' });
  });

  it('closes with 4429 on a frame over 4 KB', async () => {
    const socket = await core.live.connect(await joinAs(core, 'Alice'));
    socket.send(JSON.stringify({ subscribe: ['x'.repeat(LIVE_LIMITS.frameBytes)] }));
    expect(socket.closed).toEqual({ code: 4429, reason: 'frame too large' });
  });

  it('replays a topic once, however often a frame names it, and never again while subscribed', async () => {
    const alice = await joinAs(core, 'Alice');
    const socket = await core.live.connect(alice);
    socket.subscribe(...Array.from({ length: 32 }, () => 'board.hello'));
    socket.subscribe('board.hello');
    expect(socket.frames).toEqual([{ topic: 'board.hello', reset: true }]);
    expect(socket.closed).toBeNull();
  });

  it('closes with 4429 on a list of more than 32 topics', async () => {
    const socket = await core.live.connect(await joinAs(core, 'Alice'));
    socket.unsubscribe(...Array.from({ length: 33 }, () => 'board.hello'));
    expect(socket.closed).toEqual({ code: 4429, reason: 'too many topics' });
  });

  it('closes with 4429 past 64 topic replays a minute', async () => {
    const many: HousekeyModule = {
      id: 'many',
      permissions: [],
      migrations: [],
      live: { topics: Array.from({ length: 32 }, (_, i) => ({ id: `many.t${i}`, permission: 'signed-in' })) },
      routes() {},
    };
    core = await makeCore({ modules: [many] });
    const all = Array.from({ length: 32 }, (_, i) => `many.t${i}`);
    const socket = await core.live.connect(await joinAs(core, 'Alice'));
    socket.subscribe(...all);
    socket.unsubscribe(...all);
    socket.subscribe(...all);
    socket.unsubscribe(...all);
    expect(socket.closed).toBeNull();
    core.clock.advance(60_000);
    socket.subscribe(...all);
    socket.unsubscribe(...all);
    socket.subscribe(...all);
    socket.unsubscribe(...all);
    expect(socket.closed).toBeNull();
    socket.subscribe('many.t0');
    expect(socket.closed).toEqual({ code: 4429, reason: 'too many subscriptions' });
  });

  it('closes with 4429 a socket that has more than 1 MB waiting to be sent', () => {
    const hub = createLiveHub({ modules: [board()], db: core.db, clock: core.clock });
    let buffered = 0;
    const socket = Object.assign(fakeSocket(), { bufferedAmount: () => buffered });
    hub.open(socket, { ...IDENTITY, checkedAt: core.clock.now });
    hub.message(socket, JSON.stringify({ subscribe: ['board.changes'] }));
    buffered = LIVE_LIMITS.bufferedBytes;
    hub.publish({ topic: 'board.changes', data: '1' });
    expect(socket.closed).toBeNull();
    buffered++;
    hub.publish({ topic: 'board.changes', data: '2' });
    expect(socket.closed).toBe(4429);
    expect(socket.frames.slice(1)).toEqual([{ topic: 'board.changes', data: 1 }]);
    hub.close();
  });

  it('drops sockets that went silent for 90 seconds where the platform answers pings, on open and on the sweep', async () => {
    const hub = createLiveHub({ modules: [board()], db: core.db, clock: core.clock, checkSessions: async (ids) => new Set(ids) });
    const pings = new Map<LiveSocket, number | null>();
    const open = () => {
      const socket = fakeSocket();
      const wrapped = Object.assign(socket, { lastPing: () => pings.get(wrapped) ?? null });
      hub.open(wrapped, { ...IDENTITY, checkedAt: core.clock.now });
      return wrapped;
    };
    const sockets = Array.from({ length: 8 }, open);
    core.clock.advance(LIVE_LIMITS.silentMs - 1);
    expect(open().closed).toBe(4429);
    pings.set(sockets[0]!, core.clock.now);
    hub.message(sockets[1]!, 'ping');
    core.clock.advance(1);
    const ninth = open();
    expect(ninth.closed).toBeNull();
    expect(sockets.map((s) => s.closed)).toEqual([null, null, 1001, 1001, 1001, 1001, 1001, 1001]);
    core.clock.advance(LIVE_LIMITS.silentMs);
    await hub.sweep();
    expect([sockets[0]!.closed, sockets[1]!.closed, ninth.closed]).toEqual([1001, 1001, 1001]);

    const node = createLiveHub({ modules: [board()], db: core.db, clock: core.clock, checkSessions: async (ids) => new Set(ids) });
    const plain = fakeSocket();
    node.open(plain, { ...IDENTITY, checkedAt: core.clock.now });
    core.clock.advance(10 * LIVE_LIMITS.silentMs);
    await node.sweep();
    expect(plain.closed).toBeNull();
    hub.close();
    node.close();
  });

  it('closes a socket with 1011 when its state cannot be stored', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const hub = createLiveHub({ modules: [board()], db: core.db, clock: core.clock });
    let full = false;
    const socket = fakeSocket();
    socket.attach = () => {
      if (full) throw new Error('attachment too large');
    };
    hub.open(socket, { ...IDENTITY, checkedAt: core.clock.now });
    expect(socket.closed).toBeNull();
    full = true;
    hub.message(socket, JSON.stringify({ subscribe: ['board.changes'] }));
    expect(socket.closed).toBe(1011);
    expect(socket.frames).toEqual([]);
    expect(error).toHaveBeenCalledWith('housekey: live: storing the socket state failed', expect.any(Error));
    error.mockRestore();
    hub.close();
  });

  it('closes with 4429 after 20 frames in 10 seconds', async () => {
    const socket = await core.live.connect(await joinAs(core, 'Alice'));
    for (let i = 0; i < 20; i++) socket.send('ping');
    expect(socket.closed).toBeNull();
    core.clock.advance(LIVE_LIMITS.frameWindowMs);
    for (let i = 0; i < 20; i++) socket.send('ping');
    expect(socket.closed).toBeNull();
    socket.send('ping');
    expect(socket.closed).toEqual({ code: 4429, reason: 'too many frames' });
  });
});

describe('access changes', () => {
  it('closes every socket with 4000 after a successful admin write, not after a refused one or a read', async () => {
    core = await makeCore({ modules: [board()] });
    const admin = await makeAdmin(core, 'Alice');
    const bob = await joinAs(core, 'Bob');
    const socket = await core.live.connect(bob);
    expect((await adminApi(core, admin, 'GET', '/people')).status).toBe(200);
    expect((await adminApi(core, admin, 'PATCH', '/people/nobody', { name: 'X' })).status).toBe(404);
    expect(socket.closed).toBeNull();
    expect((await adminApi(core, admin, 'PATCH', `/people/${bob.personId}`, { name: 'Robert' })).status).toBe(200);
    expect(socket.closed).toEqual({ code: 4000, reason: expect.stringMatching(RESET_REASON) });
  });

  it('sends a socket checked before the latest reset away with 4000', async () => {
    core = await makeCore({ modules: [board()] });
    const hub = createLiveHub({ modules: [board()], db: core.db, clock: core.clock, resetMarginMs: 2_000 });
    const checkedAt = core.clock.now;
    core.clock.advance(5);
    hub.reset();
    const late = fakeSocket();
    hub.open(late, { ...IDENTITY, checkedAt });
    expect(late.closed).toBe(4000);
    const withinMargin = fakeSocket();
    hub.open(withinMargin, { ...IDENTITY, checkedAt: core.clock.now + 1_999 });
    expect(withinMargin.closed).toBe(4000);
    const after = fakeSocket();
    hub.open(after, { ...IDENTITY, checkedAt: core.clock.now + 2_000 });
    expect(after.closed).toBeNull();
    hub.close();
  });

  it('lets an identity that carries the latest reset token in within the margin', async () => {
    core = await makeCore({ modules: [board()] });
    const hub = createLiveHub({ modules: [board()], db: core.db, clock: core.clock, resetMarginMs: 2_000 });
    const open = fakeSocket();
    hub.open(open, { ...IDENTITY, checkedAt: core.clock.now });
    core.clock.advance(5);
    hub.reset();
    expect(open.closed).toBe(4000);
    const token = /^reconnect ([0-9a-f]{32})$/.exec(open.reason ?? '')?.[1];
    expect(token).toBeDefined();

    const without = fakeSocket();
    hub.open(without, { ...IDENTITY, checkedAt: core.clock.now + 10 });
    expect([without.closed, without.reason]).toEqual([4000, `reconnect ${token}`]);
    const back = fakeSocket();
    hub.open(back, { ...IDENTITY, checkedAt: core.clock.now + 10, resetToken: token });
    expect(back.closed).toBeNull();

    // A later reset makes the token stale.
    hub.reset();
    expect(back.reason).not.toBe(open.reason);
    const stale = fakeSocket();
    hub.open(stale, { ...IDENTITY, checkedAt: core.clock.now + 10, resetToken: token });
    expect([stale.closed, stale.reason]).toEqual([4000, back.reason]);
    hub.close();
  });

  it('closes every socket with 4000 when joining or pairing replaces the session of the device', async () => {
    core = await makeCore({ modules: [board()] });
    const alice = await joinAs(core, 'Alice');
    const bob = await joinAs(core, 'Bob');
    let socket = await core.live.connect(alice);
    const carol = await people.createPerson(core.svc, { name: 'Carol' });
    expect((await postJoin(core, (await invites.createInvite(core.svc, carol.id)).token)).status).toBe(303);
    expect(socket.closed).toBeNull();
    expect((await postJoin(core, (await invites.createInvite(core.svc, carol.id)).token, cookieHeader(bob.token))).status).toBe(303);
    expect(socket.closed).toEqual({ code: 4000, reason: expect.stringMatching(RESET_REASON) });

    const codeRes = await core.request('/api/me/pair-code', { method: 'POST', headers: { Origin: ORIGIN, ...cookieHeader(alice.token) } });
    const { code } = (await codeRes.json()) as { code: string };
    socket = await core.live.connect(alice);
    const paired = await core.request('/pair', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded', ...cookieHeader(alice.token) },
      body: new URLSearchParams({ code }).toString(),
    });
    expect(paired.status).toBe(303);
    expect(socket.closed).toEqual({ code: 4000, reason: expect.stringMatching(RESET_REASON) });
  });

  it("doesn't renew the session on the upgrade, which can't carry the cookie, so the next request does", async () => {
    core = await makeCore({ modules: [board()] });
    const alice = await joinAs(core, 'Alice');
    core.clock.advance(2 * 86_400_000);
    await core.live.connect(alice);
    const me = await core.request('/api/me', { headers: cookieHeader(alice.token) });
    expect(me.status).toBe(200);
    expect(me.headers.get('Set-Cookie')).toContain('Max-Age=34560000');
  });

  it('closes every socket with 4000 after a write under /api/me/', async () => {
    core = await makeCore({ modules: [board()] });
    const alice = await joinAs(core, 'Alice');
    const bob = await joinAs(core, 'Bob');
    const socket = await core.live.connect(bob);
    const res = await core.request('/api/me/signout', { method: 'POST', headers: { ...cookieHeader(alice.token), Origin: ORIGIN } });
    expect(res.status).toBe(204);
    expect(socket.closed).toEqual({ code: 4000, reason: expect.stringMatching(RESET_REASON) });
    await expect(core.live.connect(alice)).rejects.toMatchObject({ status: 401 });
  });

  it('closes with 4401 before the next send once the session expired', async () => {
    core = await makeCore({ modules: [board()] });
    const alice = await joinAs(core, 'Alice', { permissions: ['board.read', 'board.write'] });
    const bob = await joinAs(core, 'Bob', { permissions: ['board.read'] });
    const socket = await core.live.connect(bob);
    socket.subscribe('board.changes');
    const [session] = await core.svc.db.orm.select({ expiresAt: hkSession.expiresAt }).from(hkSession).where(eq(hkSession.personId, bob.personId));
    core.clock.now = session!.expiresAt;
    // Alice's session runs as long, so renew it the way a request would not: write directly.
    await core.svc.db.orm.update(hkSession).set({ expiresAt: session!.expiresAt + 1000 }).where(eq(hkSession.personId, alice.personId));
    expect((await post(alice.token, { data: 1 })).status).toBe(200);
    expect(dataFrames(socket)).toEqual([]);
    expect(socket.closed).toEqual({ code: 4401, reason: 'session ended' });
  });

  it('closes with 4000 before the next send once the socket is 24 hours old', async () => {
    core = await makeCore({ modules: [board()] });
    const alice = await joinAs(core, 'Alice', { permissions: ['board.read', 'board.write'] });
    const socket = await core.live.connect(alice);
    socket.subscribe('board.changes');
    core.clock.advance(LIVE_LIMITS.maxSocketAgeMs - 1);
    await post(alice.token, { data: 1 });
    expect(dataFrames(socket)).toHaveLength(1);
    core.clock.advance(1);
    await post(alice.token, { data: 2 });
    expect(dataFrames(socket)).toHaveLength(1);
    expect(socket.closed).toEqual({ code: 4000, reason: 'reconnect' });
  });

  it('closes with 4401 on the next sweep a session revoked by hand, or of a disabled person', async () => {
    const closes: (number | null)[] = [];
    core = await makeCore({ modules: [board()] });
    const alice = await joinAs(core, 'Alice');
    const bob = await joinAs(core, 'Bob');
    const hub = createLiveHub({ modules: [board()], db: core.db, clock: core.clock });
    for (const [i, person] of [alice, bob].entries()) {
      const [session] = await core.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, person.personId));
      closes[i] = null;
      const socket: LiveSocket = { send: () => {}, close: (code) => (closes[i] = code), attachment: () => null, attach: () => {} };
      hub.open(socket, { personId: person.personId, sessionId: session!.id, expiresAt: session!.expiresAt, permissions: [], checkedAt: core.clock.now });
    }
    await hub.sweep();
    expect(closes).toEqual([null, null]);
    await core.svc.db.orm.update(hkSession).set({ revokedAt: core.clock.now }).where(eq(hkSession.personId, alice.personId));
    await hub.sweep();
    expect(closes).toEqual([4401, null]);
    await execute('UPDATE hk_person SET disabled_at = 1 WHERE id = ?', bob.personId);
    await hub.sweep();
    expect(closes).toEqual([4401, 4401]);
    hub.close();
  });
});

describe('modules with live', () => {
  const base = { permissions: [{ id: 'xx.read', description: 'Read' }], migrations: [], routes() {} };

  it('accepts topics with a declared permission or signed-in', () => {
    expect(() => validateModules([{ id: 'xx', ...base, live: { topics: [{ id: 'xx.a', permission: 'xx.read' }, { id: 'xx.b:c', permission: 'signed-in', description: { en: 'B' } }] } }])).not.toThrow();
  });

  it('lists every problem with topics', () => {
    const modules = [
      {
        id: 'xx',
        ...base,
        live: {
          topics: [
            { id: 'y.a', permission: 'xx.read' },
            { id: 'XX.b', permission: 'xx.read' },
            { id: 'xx.a', permission: 'xx.read' },
            { id: 'xx.a', permission: 'xx.read' },
            { id: 'xx.', permission: 'xx.read' },
            { id: 'xx.c', permission: 'xx.write' },
            { id: 'xx.d', permission: 'xx.read', description: '' },
          ],
          source: 'nope',
        },
      },
      { id: 'zz', ...base, permissions: [], live: { topics: 'none' } },
    ] as unknown as HousekeyModule[];
    let error: ModuleError | null = null;
    try {
      validateModules(modules);
    } catch (err) {
      error = err as ModuleError;
    }
    expect(error?.problems).toEqual([
      'module "xx": live topic "y.a" must start with "xx." followed by a name',
      'module "xx": live topic "XX.b" must use lower-case letters, digits and . _ : - only, at most 64 characters',
      'module "xx": live topic "xx.a" is declared twice',
      'module "xx": live topic "xx." must start with "xx." followed by a name',
      'module "xx": live topic "xx.c": permission "xx.write" is not declared by the module (or use "signed-in")',
      'module "xx": live topic "xx.d": description must be a non-empty string or { en: "…", … }',
      'module "xx": live.source must be a function',
      'module "zz": live.topics must be a list',
    ]);
  });

  it('refuses live on a remote module', () => {
    const remote = { ...remoteModule({ id: 'far', permissions: [], permission: 'signed-in', target: 'https://far.example' }), live: { topics: [] } };
    expect(() => validateModules([remote])).toThrow('module "far": a remote module can\'t declare live: its code runs in another service');
  });
});

/** Timers a test moves by hand. */
function manualTimers() {
  let now = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  const timers: LiveTimers & { advance(ms: number): Promise<void>; now(): number; count(): number } = {
    set: (fn, ms) => {
      pending.set(next, { at: now + ms, fn });
      return next++;
    },
    clear: (handle) => void pending.delete(handle as number),
    async advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = [...pending].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await flush();
      }
      now = until;
      await flush();
    },
    now: () => now,
    count: () => pending.size,
  };
  return timers;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function fakeSocket() {
  const frames: unknown[] = [];
  let attachment: unknown = null;
  const socket: LiveSocket & { frames: unknown[]; closed: number | null; reason: string | null } = {
    frames,
    closed: null,
    reason: null,
    send: (text) => frames.push(text === 'pong' ? text : JSON.parse(text)),
    close: (code, reason) => {
      socket.closed = code;
      socket.reason = reason ?? null;
    },
    attachment: () => attachment,
    attach: (value) => (attachment = value),
  };
  return socket;
}

const RESET_REASON = /^reconnect [0-9a-f]{32}$/;
const IDENTITY = { personId: 'p1', sessionId: 's1', expiresAt: Number.MAX_SAFE_INTEGER, permissions: ['board.read'], checkedAt: 0 };

describe('sources', () => {
  let timers: ReturnType<typeof manualTimers>;
  let error: MockInstance<typeof console.error>;

  beforeEach(async () => {
    timers = manualTimers();
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
    core = await makeCore();
  });

  afterEach(() => error.mockRestore());

  function hubWith(source: (ctx: LiveSourceContext) => Promise<void>, secrets?: Record<string, string>) {
    const module = board(source, secrets ? Object.keys(secrets).map((id) => ({ id, description: 'A token' })) : undefined);
    return createLiveHub({ modules: [module], db: core.db, clock: timers.now, timers, secrets: (id) => secrets?.[id] });
  }

  it('starts on the first subscriber, sends kept values after the reset marker, and stops 60 s after the last one leaves', async () => {
    let ctx: LiveSourceContext | null = null;
    const starts: number[] = [];
    const hub = hubWith(async (c) => {
      ctx = c;
      starts.push(timers.now());
      c.publish('board.changes', { on: true }, { key: 'lamp' });
      c.publish('board.changes', { on: false }, { key: 'fan' });
      await new Promise<void>((resolve) => c.signal.addEventListener('abort', () => resolve()));
    });
    const first = fakeSocket();
    hub.open(first, IDENTITY);
    expect(starts).toEqual([]);
    first.frames.length = 0;
    hub.message(first, JSON.stringify({ subscribe: ['board.changes'] }));
    await flush();
    expect(starts).toEqual([0]);
    expect(first.frames).toEqual([
      { topic: 'board.changes', reset: true },
      { topic: 'board.changes', key: 'lamp', data: { on: true } },
      { topic: 'board.changes', key: 'fan', data: { on: false } },
    ]);

    ctx!.forget('board.changes', 'fan');
    ctx!.publish('board.changes', { blink: 1 });
    const second = fakeSocket();
    hub.open(second, { ...IDENTITY, sessionId: 's2' });
    hub.message(second, JSON.stringify({ subscribe: ['board.changes'] }));
    expect(second.frames).toEqual([
      { topic: 'board.changes', reset: true },
      { topic: 'board.changes', key: 'lamp', data: { on: true } },
    ]);
    expect(first.frames.slice(3)).toEqual([{ topic: 'board.changes', forget: 'fan' }, { topic: 'board.changes', data: { blink: 1 } }]);

    hub.closed(first);
    hub.message(second, JSON.stringify({ unsubscribe: ['board.changes'] }));
    await timers.advance(59_000);
    expect(ctx!.signal.aborted).toBe(false);
    // Back within the linger time: the same run continues.
    hub.message(second, JSON.stringify({ subscribe: ['board.changes'] }));
    await timers.advance(10_000);
    expect(starts).toHaveLength(1);
    hub.closed(second);
    await timers.advance(60_000);
    expect(ctx!.signal.aborted).toBe(true);
    expect(hub.running('board')).toBe(false);

    // Kept values went with the source; a stopped run can no longer publish.
    ctx!.publish('board.changes', 1, { key: 'late' });
    const third = fakeSocket();
    hub.open(third, { ...IDENTITY, sessionId: 's3' });
    hub.message(third, JSON.stringify({ subscribe: ['board.changes'] }));
    await flush();
    expect(third.frames.slice(0, 2)).toEqual([
      { topic: 'board.changes', reset: true },
      { topic: 'board.changes', key: 'lamp', data: { on: true } },
    ]);
    expect(starts).toEqual([0, 129_000]);
    hub.close();
  });

  it('restarts a source that ends or fails while wanted after 1, 2, 4 … up to 60 s, and logs errors with its secrets replaced', async () => {
    const token = 'tok-1234567890-abcdef';
    const starts: number[] = [];
    const hub = hubWith(
      async (c) => {
        starts.push(timers.now());
        if (starts.length % 2 === 0) return;
        throw new Error(`refused ${c.secrets.BOARD_TOKEN}`);
      },
      { BOARD_TOKEN: token },
    );
    const socket = fakeSocket();
    hub.open(socket, IDENTITY);
    hub.message(socket, JSON.stringify({ subscribe: ['board.changes'] }));
    await flush();
    await timers.advance(200_000);
    const gaps = starts.slice(1).map((t, i) => t - starts[i]!);
    expect(gaps.slice(0, 8)).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    const logged = error.mock.calls.filter((call) => call[0] === 'housekey: module board: live source failed').map((call) => String(call[1]));
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.every((line) => line.includes('refused [redacted]') && !line.includes(token))).toBe(true);
    expect(error.mock.calls[0]![0]).toBe('housekey: module board: live source failed');
    hub.close();
    expect(timers.count()).toBe(0);
  });

  it('starts again after a long run without waiting', async () => {
    const starts: number[] = [];
    const hub = hubWith(async () => {
      starts.push(timers.now());
      await new Promise<void>((resolve) => timers.set(resolve, 120_000));
    });
    const socket = fakeSocket();
    hub.open(socket, IDENTITY);
    hub.message(socket, JSON.stringify({ subscribe: ['board.changes'] }));
    await timers.advance(250_000);
    expect(starts).toEqual([0, 121_000, 242_000]);
    hub.close();
  });

  it('enforces the key and size limits on publish by dropping the message and logging once per topic, never throwing', async () => {
    let ctx: LiveSourceContext | null = null;
    const hub = hubWith(async (c) => {
      ctx = c;
      await new Promise<void>((resolve) => c.signal.addEventListener('abort', () => resolve()));
    });
    const socket = fakeSocket();
    hub.open(socket, IDENTITY);
    hub.message(socket, JSON.stringify({ subscribe: ['board.changes', 'board.hello'] }));
    await flush();
    for (let i = 0; i < LIVE_LIMITS.keysPerTopic; i++) ctx!.publish('board.changes', i, { key: `k${i}` });
    socket.frames.length = 0;
    expect(() => ctx!.publish('board.changes', 1, { key: 'one-more' })).not.toThrow();
    expect(socket.frames).toEqual([]);
    expect(error.mock.calls).toHaveLength(1);
    expect(error.mock.calls[0]![0]).toBe('housekey: module board: live message to board.changes dropped:');
    expect(String(error.mock.calls[0]![1])).toContain('already keeps 2000 values');
    ctx!.publish('board.changes', 1, { key: 'k0' });
    ctx!.publish('board.changes', 'x'.repeat(LIVE_LIMITS.messageBytes), { key: 'k1' });
    ctx!.publish('board.changes', undefined);
    ctx!.publish('board.changes', 1, { key: '' });
    ctx!.forget('board.changes', 'x'.repeat(300));
    expect(socket.frames).toEqual([{ topic: 'board.changes', key: 'k0', data: 1 }]);
    expect(error.mock.calls).toHaveLength(1);
    ctx!.publish('other.topic', 1);
    ctx!.publish('other.topic', 2);
    ctx!.publish('board.hello', 1, { key: '' });
    expect(error.mock.calls.map((call) => call[0])).toEqual([
      'housekey: module board: live message to board.changes dropped:',
      'housekey: module board: live message to other.topic dropped:',
      'housekey: module board: live message to board.hello dropped:',
    ]);
    expect(String(error.mock.calls[1]![1])).toContain('declares no live topic "other.topic"');
    hub.close();
  });

  it("doesn't throw out of a source's event listener that publishes 70 KB", async () => {
    let onMessage: (() => void) | null = null;
    const hub = hubWith(async (c) => {
      onMessage = () => c.publish('board.changes', 'x'.repeat(70_000));
      await new Promise<void>((resolve) => c.signal.addEventListener('abort', () => resolve()));
    });
    const socket = fakeSocket();
    hub.open(socket, IDENTITY);
    hub.message(socket, JSON.stringify({ subscribe: ['board.changes'] }));
    await flush();
    expect(() => onMessage!()).not.toThrow();
    expect(String(error.mock.calls[0]![1])).toContain('larger than 65536 bytes');
    expect(hub.running('board')).toBe(true);
    hub.close();
  });

  it('lets a restarted source see the keys an earlier run kept, so it can forget the ones that are gone', async () => {
    const seen: string[][] = [];
    let runs = 0;
    const hub = hubWith(async (c) => {
      runs++;
      seen.push(c.kept('board.changes'));
      if (runs === 1) {
        c.publish('board.changes', 1, { key: 'porch' });
        c.publish('board.changes', 2, { key: 'hall' });
        throw new Error('connection lost');
      }
      const snapshot = new Map([['hall', 3]]);
      for (const key of c.kept('board.changes')) if (!snapshot.has(key)) c.forget('board.changes', key);
      for (const [key, value] of snapshot) c.publish('board.changes', value, { key });
      expect(c.kept('other.topic')).toEqual([]);
      await new Promise<void>((resolve) => c.signal.addEventListener('abort', () => resolve()));
    });
    const socket = fakeSocket();
    hub.open(socket, IDENTITY);
    hub.message(socket, JSON.stringify({ subscribe: ['board.changes'] }));
    await flush();
    await timers.advance(1_000);
    expect(seen).toEqual([[], ['porch', 'hall']]);
    expect(socket.frames.slice(-2)).toEqual([
      { topic: 'board.changes', forget: 'porch' },
      { topic: 'board.changes', key: 'hall', data: 3 },
    ]);
    const later = fakeSocket();
    hub.open(later, { ...IDENTITY, sessionId: 's2' });
    hub.message(later, JSON.stringify({ subscribe: ['board.changes'] }));
    expect(later.frames).toEqual([
      { topic: 'board.changes', reset: true },
      { topic: 'board.changes', key: 'hall', data: 3 },
    ]);
    hub.close();
  });

  it('logs a source that returns while still wanted, the first time and once the wait is longest', async () => {
    const hub = hubWith(async () => {});
    const socket = fakeSocket();
    hub.open(socket, IDENTITY);
    hub.message(socket, JSON.stringify({ subscribe: ['board.changes'] }));
    await flush();
    await timers.advance(400_000);
    expect(error.mock.calls).toEqual([
      ['housekey: module board: live source ended while still wanted; starting it again in 1 s'],
      ['housekey: module board: live source ended while still wanted; starting it again in 60 s'],
    ]);
    hub.close();
  });

  it("doesn't start the source of a module with a secret that isn't set", async () => {
    const source = vi.fn(async () => {});
    const module = board(source, [{ id: 'BOARD_TOKEN', description: 'A token' }]);
    const hub = createLiveHub({ modules: [module], db: core.db, clock: timers.now, timers });
    const socket = fakeSocket();
    hub.open(socket, IDENTITY);
    hub.message(socket, JSON.stringify({ subscribe: ['board.changes'] }));
    await timers.advance(5_000);
    expect(source).not.toHaveBeenCalled();
    hub.close();
  });

  it('restores sockets from their attachments and starts wanted sources (Cloudflare hibernation)', async () => {
    const starts: number[] = [];
    const run = async (c: LiveSourceContext) => {
      starts.push(timers.now());
      await new Promise<void>((resolve) => c.signal.addEventListener('abort', () => resolve()));
    };
    const before = hubWith(run);
    const socket = fakeSocket();
    before.open(socket, IDENTITY);
    before.message(socket, JSON.stringify({ subscribe: ['board.changes'] }));
    await flush();
    before.close();
    socket.closed = null;

    const after = hubWith(run);
    after.restore(socket);
    await flush();
    expect(starts).toHaveLength(2);
    after.publish({ topic: 'board.changes', data: '{"n":1}' });
    expect(socket.frames.at(-1)).toEqual({ topic: 'board.changes', data: { n: 1 } });
    after.close();
  });
});
