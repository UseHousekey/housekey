import { env, exports } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { d1Db } from '@housekey/cloudflare';
import { coreMigrations, invites, migrate, moduleMigrations, people, validateModules } from '@housekey/core/internal';
import { notes } from '@housekey/example-notes-module';
import { completeSetup, emptyDb, serviceContext } from '../../testing/src/helpers';
import { makePushKeys } from '../../testing/src/push';
import { probe } from '../../../test/probe-modules';

const ORIGIN = 'https://example.com';

function fetchWorker(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(ORIGIN + path, init));
}

async function signIn(name: string): Promise<string> {
  const svc = serviceContext(d1Db(env.DB));
  const person = await people.createPerson(svc, { name });
  const invite = await invites.createInvite(svc, person.id);
  const joined = await fetchWorker(`/join/${invite.token}`, { method: 'POST', headers: { Origin: ORIGIN }, redirect: 'manual' });
  return joined.headers.get('Set-Cookie')!.split(';')[0]!;
}

async function subscribe(cookie: string, endpoint: string): Promise<void> {
  const keys = await makePushKeys();
  const res = await fetchWorker('/api/me/push', {
    method: 'PUT',
    headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }),
  });
  expect(res.status).toBe(204);
}

describe('notifications on Cloudflare', () => {
  beforeEach(async () => {
    const db = await emptyDb();
    await migrate(db, [...coreMigrations, ...moduleMigrations(validateModules([notes, probe]))]);
    await completeSetup(serviceContext(db));
  });

  it('sends from a route with Web Crypto in workerd', async () => {
    const cookie = await signIn('Alice');
    await subscribe(cookie, 'https://fcm.googleapis.com/fcm/send/workerd-1');
    const before = ((await (await fetchWorker('/api/probe/pushes', { headers: { Cookie: cookie } })).json()) as { pushes: unknown[] }).pushes.length;
    const sent = await fetchWorker('/api/probe/notify', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Hello' }),
    });
    expect(await sent.json()).toEqual({ sent: 1, dropped: 0 });
    const { pushes } = (await (await fetchWorker('/api/probe/pushes', { headers: { Cookie: cookie } })).json()) as { pushes: { endpoint: string; headers: Record<string, string> }[] };
    expect(pushes.length).toBe(before + 1);
    expect(pushes.at(-1)).toMatchObject({ endpoint: 'https://fcm.googleapis.com/fcm/send/workerd-1', headers: { 'content-encoding': 'aes128gcm' } });
  });

  it('sends to at most 40 devices per request', async () => {
    const cookies: string[] = [];
    for (let i = 0; i < 41; i++) cookies.push(await signIn(`Person ${i}`));
    for (const [i, cookie] of cookies.entries()) await subscribe(cookie, `https://fcm.googleapis.com/fcm/send/many-${i}`);
    const ids = (await people.listPeople(serviceContext(d1Db(env.DB)))).map((p) => p.id);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await fetchWorker('/api/probe/notify', {
      method: 'POST',
      headers: { Cookie: cookies[0]!, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Everyone', people: ids }),
    });
    expect(await res.json()).toEqual({ sent: 40, dropped: 1 });
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('at most 40');
    warn.mockRestore();
  });
});
