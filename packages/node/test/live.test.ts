import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { defaultRandom, hkSetup, invites, people, roles } from '@housekey/core/internal';
import { notes } from '../../../examples/modules/notes/src/index';
import { createNodeServer, type NodeServer } from '../src/server';
import { openDatabase, sqliteDb } from '../src/db';

const ORIGIN = 'https://home.example.com';

let dir: string;
let server: NodeServer;
let base: string;
let port: number;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hk-node-live-'));
  const assetsDir = join(dir, 'assets');
  mkdirSync(join(assetsDir, '_hk'), { recursive: true });
  writeFileSync(join(assetsDir, '_headers'), '');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  server = createNodeServer({ modules: [notes], env: { PUBLIC_ORIGIN: ORIGIN, DATABASE_PATH: join(dir, 'housekey.db'), ASSETS_DIR: assetsDir, PORT: '0', HOST: '127.0.0.1' } });
  port = (await server.listen()).port;
  base = `http://127.0.0.1:${port}`;
  await server.handle(new Request('http://housekey/api/me'), '127.0.0.1');
  const database = openDatabase(server.config.databasePath);
  await sqliteDb(database).orm.update(hkSetup).set({ completedAt: Date.now(), generatedCode: null });
  database.close();
});

afterEach(async () => {
  await server.close({ drainMs: 100 });
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function signIn(name: string): Promise<{ cookie: string; personId: string }> {
  const database = openDatabase(server.config.databasePath);
  const svc = { db: sqliteDb(database), clock: Date.now, random: defaultRandom };
  const person = await people.createPerson(svc, { name });
  const role = await roles.createRole(svc, { name: `role ${name}`, permissions: ['notes.read', 'notes.write'] });
  await roles.assignRole(svc, person.id, role.id);
  const invite = await invites.createInvite(svc, person.id);
  database.close();
  const joined = await fetch(`${base}/join/${invite.token}`, { method: 'POST', headers: { Origin: ORIGIN }, redirect: 'manual' });
  return { cookie: joined.headers.get('Set-Cookie')!.split(';')[0]!, personId: person.id };
}

interface Client {
  ws: WebSocket;
  frames: unknown[];
  waitFor(match: (frame: unknown) => boolean): Promise<unknown>;
  closed: Promise<{ code: number; reason: string }>;
}

function open(cookie: string | null, origin: string | null = ORIGIN): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/hk/live`, { headers: cookie ? { Cookie: cookie } : {}, ...(origin ? { origin } : {}) });
  const frames: unknown[] = [];
  const listeners = new Set<() => void>();
  ws.on('message', (data) => {
    const text = data.toString();
    frames.push(text === 'pong' ? text : JSON.parse(text));
    for (const listener of [...listeners]) listener();
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  return new Promise((resolve, reject) => {
    ws.on('open', () =>
      resolve({
        ws,
        frames,
        closed,
        waitFor: (match) =>
          new Promise((done, fail) => {
            const timer = setTimeout(() => fail(new Error(`no frame; got ${JSON.stringify(frames)}`)), 2000);
            const check = () => {
              const found = frames.find(match);
              if (found === undefined) return;
              clearTimeout(timer);
              listeners.delete(check);
              done(found);
            };
            listeners.add(check);
            check();
          }),
      }),
    );
    ws.on('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (d: Buffer) => (body += d.toString()));
      res.on('end', () => reject(Object.assign(new Error(`refused with ${res.statusCode}`), { status: res.statusCode, body })));
    });
    ws.on('error', () => {});
  });
}

const isReset = (frame: unknown) => (frame as { reset?: boolean }).reset === true;
const isData = (frame: unknown) => typeof frame === 'object' && frame !== null && 'data' in frame;

describe('live updates on Node', () => {
  it('refuses an upgrade without a session (401) or from another origin (403), with the core error body', async () => {
    await expect(open(null)).rejects.toMatchObject({ status: 401, body: '{"error":"unauthenticated"}' });
    const alice = await signIn('Alice');
    await expect(open(alice.cookie, 'https://evil.example')).rejects.toMatchObject({ status: 403, body: '{"error":"bad_origin"}' });
    await expect(open(alice.cookie, null)).rejects.toMatchObject({ status: 403 });
  });

  it('answers 400 to an upgrade elsewhere or to another protocol, without reaching the core', async () => {
    const alice = await signIn('Alice');
    const upgrade = (path: string, protocol: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request(`${base}${path}`, { headers: { Connection: 'Upgrade', Upgrade: protocol, Origin: ORIGIN, Cookie: alice.cookie } });
        req.on('response', (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('upgrade', (res, socket) => {
          socket.destroy();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end();
      });
    expect(await upgrade('/api/me', 'websocket')).toBe(400);
    expect(await upgrade('/api/hk/live', 'h2c')).toBe(400);
    expect(await upgrade('/api/me', 'h2c')).toBe(400);
  });

  it("delivers a note change to the writer's other device only, and answers ping", async () => {
    const alice = await signIn('Alice');
    const bob = await signIn('Bob');
    const [phone, bobs] = await Promise.all([open(alice.cookie), open(bob.cookie)]);
    for (const client of [phone, bobs]) client.ws.send(JSON.stringify({ subscribe: ['notes.changes'] }));
    await Promise.all([phone.waitFor(isReset), bobs.waitFor(isReset)]);
    const res = await fetch(`${base}/api/notes`, { method: 'POST', headers: { Cookie: alice.cookie, Origin: ORIGIN, 'Content-Type': 'application/json' }, body: '{"body":"Milk"}' });
    const { note } = (await res.json()) as { note: { id: string } };
    expect(await phone.waitFor(isData)).toEqual({ topic: 'notes.changes', data: { id: note.id } });
    phone.ws.send('ping');
    await phone.waitFor((f) => f === 'pong');
    expect(bobs.frames.filter(isData)).toEqual([]);
  });

  it('closes sockets with 4000 after an access change and with 1001 on shutdown', async () => {
    const alice = await signIn('Alice');
    const bob = await signIn('Bob');
    const first = await open(bob.cookie);
    await fetch(`${base}/api/me/signout`, { method: 'POST', headers: { Cookie: alice.cookie, Origin: ORIGIN } });
    expect((await first.closed).code).toBe(4000);
    const second = await open(bob.cookie);
    await server.close({ drainMs: 100 });
    expect((await second.closed).code).toBe(1001);
  });
});
