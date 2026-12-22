import { env, exports } from 'cloudflare:workers';
import { createExecutionContext, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorker, d1Db, HousekeyLive, type CloudflareEnv } from '@housekey/cloudflare';
import { coreMigrations, invites, migrate, moduleMigrations, people, roles, validateModules } from '@housekey/core/internal';
import { notes } from '@housekey/example-notes-module';
import { completeSetup, emptyDb, serviceContext } from '../../testing/src/helpers';

const ORIGIN = 'https://example.com';
const UPGRADE = { Upgrade: 'websocket', Origin: ORIGIN };

function fetchWorker(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(ORIGIN + path, init));
}

async function signIn(name: string, permissions: string[]): Promise<{ cookie: string; personId: string }> {
  const svc = serviceContext(d1Db(env.DB));
  const person = await people.createPerson(svc, { name });
  if (permissions.length > 0) {
    const role = await roles.createRole(svc, { name: `role ${name}`, permissions });
    await roles.assignRole(svc, person.id, role.id);
  }
  const invite = await invites.createInvite(svc, person.id);
  const joined = await fetchWorker(`/join/${invite.token}`, { method: 'POST', headers: { Origin: ORIGIN }, redirect: 'manual' });
  return { cookie: joined.headers.get('Set-Cookie')!.split(';')[0]!, personId: person.id };
}

interface Client {
  frames: unknown[];
  closed: { code: number; reason: string } | null;
  socket: WebSocket;
  waitFor(match: (frame: unknown) => boolean): Promise<unknown>;
  waitClosed(): Promise<{ code: number; reason: string }>;
}

async function connect(cookie: string, headers: Record<string, string> = {}, query = ''): Promise<Client> {
  const res = await fetchWorker(`/api/hk/live${query}`, { headers: { ...UPGRADE, Cookie: cookie, ...headers } });
  expect(res.status).toBe(101);
  const socket = res.webSocket!;
  socket.accept();
  const client: Client = {
    frames: [],
    closed: null,
    socket,
    waitFor: (match) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no frame; got ${JSON.stringify(client.frames)}`)), 2000);
        const check = () => {
          const found = client.frames.find(match);
          if (found === undefined) return;
          clearTimeout(timer);
          socket.removeEventListener('message', check);
          resolve(found);
        };
        socket.addEventListener('message', check);
        check();
      }),
    waitClosed: () =>
      new Promise((resolve, reject) => {
        if (client.closed) return resolve(client.closed);
        const timer = setTimeout(() => reject(new Error('not closed')), 2000);
        socket.addEventListener('close', () => {
          clearTimeout(timer);
          resolve(client.closed!);
        });
      }),
  };
  socket.addEventListener('message', (event) => {
    client.frames.push(event.data === 'pong' ? 'pong' : JSON.parse(event.data as string));
  });
  socket.addEventListener('close', (event) => {
    client.closed = { code: event.code, reason: event.reason };
  });
  return client;
}

async function addNote(cookie: string, body: string): Promise<string> {
  const res = await fetchWorker('/api/notes', { method: 'POST', headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ body }) });
  expect(res.status).toBe(201);
  return ((await res.json()) as { note: { id: string } }).note.id;
}

const isData = (frame: unknown) => typeof frame === 'object' && frame !== null && 'data' in frame;

describe('live updates on Cloudflare', () => {
  beforeEach(async () => {
    // The test Worker migrates once per isolate, so each test brings back every table it expects.
    const db = await emptyDb();
    await migrate(db, [...coreMigrations, ...moduleMigrations(validateModules([notes]))]);
    await completeSetup(serviceContext(db));
  });

  it('upgrades through the Durable Object, untouched by the header middleware, and delivers to the writer only', async () => {
    const alice = await signIn('Alice', ['notes.read', 'notes.write']);
    const bob = await signIn('Bob', ['notes.read', 'notes.write']);

    const res = await fetchWorker('/api/hk/live', { headers: { ...UPGRADE, Cookie: alice.cookie } });
    expect(res.status).toBe(101);
    expect(res.webSocket).toBeTruthy();
    expect(res.headers.get('Content-Security-Policy')).toBeNull();
    res.webSocket!.accept();
    res.webSocket!.close(1000);

    const phone = await connect(alice.cookie);
    const laptop = await connect(alice.cookie);
    const bobs = await connect(bob.cookie);
    for (const client of [phone, laptop, bobs]) client.socket.send(JSON.stringify({ subscribe: ['notes.changes'] }));
    for (const client of [phone, laptop, bobs]) await client.waitFor((f) => (f as { reset?: boolean }).reset === true);

    const id = await addNote(alice.cookie, 'Milk');
    for (const client of [phone, laptop]) expect(await client.waitFor(isData)).toEqual({ topic: 'notes.changes', data: { id } });
    phone.socket.send('ping');
    await phone.waitFor((f) => f === 'pong');
    expect(bobs.frames.filter(isData)).toEqual([]);
  });

  it('ignores an identity header sent from outside', async () => {
    const alice = await signIn('Alice', ['notes.read', 'notes.write']);
    const bob = await signIn('Bob', ['notes.read']);
    const forged = JSON.stringify({ personId: alice.personId, sessionId: 'x', expiresAt: Date.now() + 60_000, permissions: ['notes.read'], checkedAt: Date.now() + 60_000 });
    const refused = await fetchWorker('/api/hk/live', { headers: { ...UPGRADE, 'X-Hk-Live-Identity': forged } });
    expect(refused.status).toBe(401);
    const seen = await fetchWorker('/api/probe/live-identity', { headers: { Cookie: bob.cookie, 'X-Hk-Live-Identity': forged } });
    expect(await seen.json()).toEqual({ header: null });

    const asBob = await connect(bob.cookie, { 'X-Hk-Live-Identity': forged });
    asBob.socket.send(JSON.stringify({ subscribe: ['notes.changes'] }));
    await asBob.waitFor((f) => (f as { reset?: boolean }).reset === true);
    const aliceWatch = await connect(alice.cookie);
    aliceWatch.socket.send(JSON.stringify({ subscribe: ['notes.changes'] }));
    await aliceWatch.waitFor((f) => (f as { reset?: boolean }).reset === true);
    await addNote(alice.cookie, 'For Alice only');
    await aliceWatch.waitFor(isData);
    expect(asBob.frames.filter(isData)).toEqual([]);
  });

  it('answers the close of a browser and frees its place in the per-session limit', async () => {
    const alice = await signIn('Alice', []);
    const clients = [];
    for (let i = 0; i < 8; i++) clients.push(await connect(alice.cookie));
    clients[0]!.socket.close(1000, 'bye');
    expect((await clients[0]!.waitClosed()).code).toBe(1000);
    const ninth = await connect(alice.cookie);
    ninth.socket.send('ping');
    await ninth.waitFor((f) => f === 'pong');
    expect(ninth.closed).toBeNull();
    for (const client of [...clients.slice(1), ninth]) client.socket.close(1000);
  });

  it('closes the sockets of a revoked session on the alarm', async () => {
    const alice = await signIn('Alice', []);
    const bob = await signIn('Bob', []);
    const [a, b] = [await connect(alice.cookie), await connect(bob.cookie)];
    await env.DB.prepare('UPDATE hk_session SET revoked_at = ? WHERE person_id = ?').bind(Date.now(), alice.personId).run();
    const stub = env.HK_LIVE.get(env.HK_LIVE.idFromName('live'));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await a.waitClosed()).code).toBe(4401);
    expect(b.closed).toBeNull();
    b.socket.close(1000);
  });

  it('closes the sockets of a deleted person on the alarm', async () => {
    const alice = await signIn('Alice', []);
    const bob = await signIn('Bob', []);
    const [a, b] = [await connect(alice.cookie), await connect(bob.cookie)];
    const svc = serviceContext(d1Db(env.DB));
    await env.DB.prepare('UPDATE hk_person SET disabled_at = ? WHERE id = ?').bind(Date.now(), alice.personId).run();
    expect(await people.deletePerson(svc, alice.personId)).toBe(true);
    const stub = env.HK_LIVE.get(env.HK_LIVE.idFromName('live'));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await a.waitClosed()).code).toBe(4401);
    expect(b.closed).toBeNull();
    b.socket.close(1000);
  });

  it('takes back open sockets with their topics when the object starts again', async () => {
    const alice = await signIn('Alice', ['notes.read']);
    const client = await connect(alice.cookie);
    client.socket.send(JSON.stringify({ subscribe: ['notes.changes'] }));
    await client.waitFor((f) => (f as { reset?: boolean }).reset === true);
    const stub = env.HK_LIVE.get(env.HK_LIVE.idFromName('live'));
    await runInDurableObject(stub, (_instance, state) => {
      const restarted = new HousekeyLive(state, env as unknown as CloudflareEnv);
      restarted.publish({ topic: 'notes.changes', data: '{"restored":true}' });
    });
    expect(await client.waitFor(isData)).toEqual({ topic: 'notes.changes', data: { restored: true } });
    client.socket.close(1000);
  });

  it('closes every socket with 4000 after an access change, and lets a browser back in at once with the token of the reset', async () => {
    const alice = await signIn('Alice', ['notes.read']);
    const bob = await signIn('Bob', ['notes.read']);
    const client = await connect(bob.cookie);
    client.socket.send(JSON.stringify({ subscribe: ['notes.changes'] }));
    await client.waitFor((f) => (f as { reset?: boolean }).reset === true);
    const out = await fetchWorker('/api/me/signout', { method: 'POST', headers: { Cookie: alice.cookie, Origin: ORIGIN } });
    expect(out.status).toBe(204);
    const closed = await client.waitClosed();
    expect(closed.code).toBe(4000);

    // Within the margin after the reset, only a browser that brings the reset's token is let in.
    const token = /^reconnect ([0-9a-f]{32})$/.exec(closed.reason)?.[1];
    expect(token).toBeDefined();

    const early = await connect(bob.cookie);
    expect(await early.waitClosed()).toEqual({ code: 4000, reason: `reconnect ${token}` });
    const stale = await connect(bob.cookie, {}, `?reset=${'0'.repeat(32)}`);
    expect((await stale.waitClosed()).code).toBe(4000);

    const back = await connect(bob.cookie, {}, `?reset=${token}`);
    back.socket.send(JSON.stringify({ subscribe: ['notes.changes'] }));
    await back.waitFor((f) => (f as { reset?: boolean }).reset === true);
    expect(back.closed).toBeNull();
    back.socket.close(1000);
  });

  it('answers 403 to an upgrade from another origin', async () => {
    const alice = await signIn('Alice', []);
    const res = await fetchWorker('/api/hk/live', { headers: { Upgrade: 'websocket', Origin: 'https://evil.example', Cookie: alice.cookie } });
    expect(res.status).toBe(403);
  });

  it('without the HK_LIVE binding answers 503 live_unavailable, publish does nothing, and says so once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const worker = createWorker({ modules: [notes] });
      const { HK_LIVE: _live, ...rest } = env as unknown as CloudflareEnv;
      const call = async (path: string, init?: RequestInit) => {
        const ctx = createExecutionContext();
        const res = (await worker.fetch!(new Request(ORIGIN + path, init) as never, rest, ctx)) as Response;
        await waitOnExecutionContext(ctx);
        return res;
      };
      const alice = await signIn('Alice', ['notes.read', 'notes.write']);
      const res = await call('/api/hk/live', { headers: { ...UPGRADE, Cookie: alice.cookie } });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'live_unavailable' });
      const created = await call('/api/notes', { method: 'POST', headers: { Cookie: alice.cookie, Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ body: 'x' }) });
      expect(created.status).toBe(201);
      const warnings = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('HK_LIVE'));
      expect(warnings).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });
});
