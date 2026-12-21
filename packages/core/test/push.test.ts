import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  base64url,
  base64urlDecode,
  checkNotification,
  checkSubscription,
  defineModule,
  encryptPayload,
  hkMeta,
  hkPushSubscription,
  hkSession,
  housekeeping,
  INSTANCE_ORIGIN_META,
  invites,
  isKnownPushService,
  people,
  PUSH_LIMITS,
  pushTopic,
  pushTransportOf,
  testPushTransportOption,
  VAPID_KEY_META,
  vapidToken,
  type JobContext,
  type NotifyOptions,
} from '@housekey/core/internal';
import { apps } from '../../../test/generated/registry';
import { adminApi, makeAdmin } from '../../testing/src/admin';
import { bearerHeader, callSecretRoute, cookieHeader, joinAs, makeCore, ORIGIN, postJoin, type TestCore, type TestPerson } from '../../testing/src/helpers';
import { decryptPush } from '../../testing/src/push';

const SECRET = 'a-long-random-value-for-the-alerts-hook-0123456789';

let sourceNotified: { sent: number; dropped: number } | null = null;

const alerts = defineModule({
  id: 'alerts',
  permissions: [
    { id: 'alerts.home', description: 'Home alerts' },
    { id: 'alerts.secure', description: 'Lock alerts' },
  ],
  migrations: [],
  secrets: [{ id: 'ALERTS_HOOK', description: 'For the hook', optional: true }],
  routes(r) {
    r.post('/send', { permission: 'signed-in' }, async (c) => c.json(await c.notify(await c.readJson<NotifyOptions>())));
    r.post('/later', { permission: 'signed-in' }, async (c) => {
      void c.notify({ title: 'Later', to: { people: [c.person.id] } });
      return c.json({ ok: true });
    });
    r.post('/twice', { permission: 'signed-in' }, async (c) => {
      const options = await c.readJson<NotifyOptions>();
      return c.json([await c.notify(options), await c.notify(options)]);
    });
    r.get('/self', { permission: 'signed-in' }, async (c) => c.json(await c.notify({ title: 'Viewed', to: { people: [c.person.id] } })));
    r.post('/hook', { secret: 'ALERTS_HOOK' }, async (c) => c.json(await c.notify(await c.readJson<NotifyOptions>())));
  },
  jobs: [
    {
      id: 'remind',
      every: 1,
      run: async (ctx) => {
        await ctx.notify({ title: 'From a job', to: { permissions: ['alerts.home'] } });
      },
    },
  ],
  live: {
    topics: [{ id: 'alerts.state', permission: 'alerts.home' }],
    async source(ctx) {
      sourceNotified = await ctx.notify({ title: 'From a source', to: { permissions: ['alerts.home'] } });
      // A wrong call never throws in a source.
      await ctx.notify({ title: 'x', to: { permissions: ['not.declared'] } });
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
    },
  },
});

function json(person: Pick<TestPerson, 'token'>, body: unknown, method = 'POST'): RequestInit {
  return { method, headers: { ...cookieHeader(person.token), Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

async function notify(core: TestCore, person: TestPerson, options: NotifyOptions): Promise<{ sent: number; dropped: number }> {
  const res = await core.request('/api/alerts/send', json(person, options));
  expect(res.status).toBe(200);
  return res.json();
}

describe('RFC 8291 encryption', () => {
  // Appendix A of RFC 8291.
  const plaintext = 'When I grow up, I want to be a watermelon';
  const asPublic = 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8';
  const asPrivate = 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw';
  const uaPublic = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
  const uaPrivate = 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94';
  const auth = 'BTBZMqHH6r4Tts7J_aSIgg';
  const salt = 'DGv6ra1nlYgDCS1FRnbzlw';
  const body =
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN';

  function privateJwk(publicKey: string, d: string) {
    const point = base64urlDecode(publicKey)!;
    return { kty: 'EC', crv: 'P-256', x: base64url(point.slice(1, 33)), y: base64url(point.slice(33)), d };
  }

  it('produces the message of the test vector', async () => {
    const privateKey = await crypto.subtle.importKey('jwk', privateJwk(asPublic, asPrivate), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const encrypted = await encryptPayload(new TextEncoder().encode(plaintext), { p256dh: uaPublic, auth }, { salt: base64urlDecode(salt)!, keys: { privateKey, publicKey: base64urlDecode(asPublic)! } });
    expect(base64url(encrypted)).toBe(body);
  });

  it('is read back by the receiving device, also with fresh keys and salt', async () => {
    const privateKey = await crypto.subtle.importKey('jwk', privateJwk(uaPublic, uaPrivate), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const keys = { privateKey, p256dh: uaPublic, auth };
    expect(await decryptPush(base64urlDecode(body)!, keys)).toBe(plaintext);
    const fresh = await encryptPayload(new TextEncoder().encode('Grandma is here'), keys);
    expect(base64url(fresh)).not.toContain(salt);
    expect(await decryptPush(fresh, keys)).toBe('Grandma is here');
  });

  it('refuses payloads larger than one record and keys of the wrong size', async () => {
    await expect(encryptPayload(new Uint8Array(4000), { p256dh: uaPublic, auth })).rejects.toThrow(RangeError);
    await expect(encryptPayload(new Uint8Array(1), { p256dh: uaPublic.slice(4), auth })).rejects.toThrow(TypeError);
  });
});

describe('VAPID', () => {
  it('signs an ES256 token that verifies with the public key and carries aud, exp and sub', async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const now = Date.UTC(2026, 11, 21, 12);
    const token = await vapidToken(pair.privateKey, 'https://fcm.googleapis.com', 'https://home.example.com', now);
    const [header, claims, signature] = token.split('.') as [string, string, string];
    const decode = (part: string) => JSON.parse(new TextDecoder().decode(base64urlDecode(part)!)) as Record<string, unknown>;
    expect(decode(header)).toEqual({ typ: 'JWT', alg: 'ES256' });
    const payload = decode(claims) as { aud: string; exp: number; sub: string };
    expect(payload.aud).toBe('https://fcm.googleapis.com');
    expect(payload.sub).toBe('https://home.example.com');
    expect(payload.exp * 1000).toBeGreaterThan(now + PUSH_LIMITS.vapidCacheMs);
    expect(payload.exp * 1000).toBeLessThanOrEqual(now + 24 * 60 * 60_000);
    const valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pair.publicKey, base64urlDecode(signature)!, new TextEncoder().encode(`${header}.${claims}`));
    expect(valid).toBe(true);
  });
});

describe('push service allowlist', () => {
  const ok = (url: string) => isKnownPushService(new URL(url));

  it('accepts the four push services', () => {
    expect(ok('https://fcm.googleapis.com/fcm/send/abc:APA91b')).toBe(true);
    expect(ok('https://web.push.apple.com/QGuQyavXutnMH')).toBe(true);
    expect(ok('https://api.push.apple.com/x')).toBe(true);
    expect(ok('https://updates.push.services.mozilla.com/wpush/v2/gAAAA')).toBe(true);
    expect(ok('https://wns2-par02p.notify.windows.com/w/?token=BQYAAA')).toBe(true);
    expect(ok('HTTPS://FCM.GOOGLEAPIS.COM/fcm/send/x')).toBe(true);
  });

  it.each([
    ['http', 'http://fcm.googleapis.com/fcm/send/x'],
    ['another host', 'https://example.com/push'],
    ['a look-alike suffix', 'https://fcm.googleapis.com.evil.com/x'],
    ['a look-alike prefix', 'https://evilpush.apple.com/x'],
    ['the bare suffix', 'https://push.apple.com/x'],
    ['a trailing dot', 'https://fcm.googleapis.com./x'],
    ['an IPv4 literal', 'https://142.250.1.1/x'],
    ['an IPv6 literal', 'https://[::1]/x'],
    ['a private address', 'https://192.168.1.10/x'],
    ['localhost', 'https://localhost/x'],
    ['a port', 'https://fcm.googleapis.com:8443/x'],
    ['even port 443 written out, which the parser drops', 'https://evil.com:443/x'],
    ['userinfo', 'https://user:pass@fcm.googleapis.com/x'],
    ['a user only', 'https://user@web.push.apple.com/x'],
    ['a fragment', 'https://fcm.googleapis.com/x#y'],
    ['another scheme', 'wss://fcm.googleapis.com/x'],
  ])('refuses %s', (_name, url) => {
    expect(ok(url)).toBe(false);
  });

  const keys = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' };

  it('checks a whole subscription: length, keys and canonical endpoint', () => {
    expect(checkSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys }, isKnownPushService)).toEqual({
      ok: true,
      value: { endpoint: 'https://fcm.googleapis.com/fcm/send/x', ...keys },
    });
    const long = `https://fcm.googleapis.com/${'a'.repeat(PUSH_LIMITS.endpointBytes)}`;
    expect(checkSubscription({ endpoint: long, keys }, isKnownPushService)).toMatchObject({ ok: false, message: expect.stringContaining('2048') });
    expect(checkSubscription({ endpoint: 'https://example.com/x', keys }, isKnownPushService)).toMatchObject({ ok: false });
    const short = { p256dh: keys.p256dh.slice(0, 40), auth: keys.auth };
    expect(checkSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: short }, isKnownPushService)).toMatchObject({ ok: false, message: expect.stringContaining('p256dh') });
    const compressed = { p256dh: base64url(new Uint8Array([3, ...base64urlDecode(keys.p256dh)!.slice(1)])), auth: keys.auth };
    expect(checkSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: compressed }, isKnownPushService)).toMatchObject({ ok: false });
    expect(checkSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { ...keys, auth: 'AAAA' } }, isKnownPushService)).toMatchObject({
      ok: false,
      message: expect.stringContaining('auth'),
    });
    expect(checkSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { ...keys, auth: keys.auth + '+/' } }, isKnownPushService)).toMatchObject({ ok: false });
    expect(checkSubscription(null, isKnownPushService)).toMatchObject({ ok: false });
  });
});

describe('notify options', () => {
  const check = (options: Partial<NotifyOptions>) => () => checkNotification(alerts, { title: 'Door', to: { people: ['p'] }, ...options } as NotifyOptions);

  it('fills the defaults', () => {
    expect(check({})()).toEqual({ title: 'Door', body: '', url: '/', urgency: 'normal', ttl: 86_400, people: ['p'] });
  });

  it('limits title and body', () => {
    expect(check({ title: 'x'.repeat(120) })).not.toThrow();
    expect(check({ title: 'x'.repeat(121) })).toThrow(/title is longer than 120/);
    expect(check({ title: '' })).toThrow(TypeError);
    expect(check({ body: 'x'.repeat(1000) })).not.toThrow();
    expect(check({ body: 'x'.repeat(1001) })).toThrow(/body is longer than 1000/);
    expect(check({ body: '\u0001'.repeat(1000), title: '\u0001'.repeat(120) })).toThrow(/too large/);
  });

  it('allows only paths on the instance as url', () => {
    expect(check({ url: '/apps/notes/?id=1' })).not.toThrow();
    for (const url of ['https://evil.example/', '//evil.example/', '/\\evil.example', 'javascript:alert(1)', 'notes', '/a b', `/${'x'.repeat(600)}`]) {
      expect(check({ url })).toThrow(/url must be a path/);
    }
  });

  it('needs recipients, and only the module\'s own permissions', () => {
    expect(() => checkNotification(alerts, { title: 'x', to: {} } as NotifyOptions)).toThrow(/permissions, people or both/);
    expect(check({ to: { permissions: ['alerts.home'] } })).not.toThrow();
    expect(check({ to: { permissions: ['notes.read'] } })).toThrow(/not declared by module "alerts"/);
    expect(check({ urgency: 'low' as 'high' })).toThrow(/urgency/);
    expect(check({ ttl: -1 })).toThrow(/ttl/);
    expect(check({ tag: 'x'.repeat(65) })).toThrow(/tag/);
  });

  it('makes a tag into a valid Topic header', async () => {
    expect(await pushTopic('door')).toBe('door');
    const hashed = await pushTopic('lock.front_door');
    expect(hashed).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(await pushTopic('lock.front_door')).toBe(hashed);
  });
});

describe('push endpoints and sending', () => {
  let core: TestCore;
  let alice: TestPerson;
  let bob: TestPerson;

  beforeEach(async () => {
    sourceNotified = null;
    core = await makeCore({ modules: [alerts], apps, secrets: { ALERTS_HOOK: SECRET } });
    alice = await joinAs(core, 'Alice', { permissions: ['alerts.home'] });
    bob = await joinAs(core, 'Bob', { permissions: ['alerts.home', 'alerts.secure'] });
  });

  it('gives signed-in devices the public key, the same each time', async () => {
    expect((await core.request('/api/hk/push-key')).status).toBe(401);
    const first = (await (await core.request('/api/hk/push-key', { headers: cookieHeader(alice.token) })).json()) as { publicKey: string };
    const point = base64urlDecode(first.publicKey)!;
    expect(point.byteLength).toBe(65);
    expect(point[0]).toBe(4);
    const second = (await (await core.request('/api/hk/push-key', { headers: cookieHeader(bob.token) })).json()) as { publicKey: string };
    expect(second.publicKey).toBe(first.publicKey);
    expect(await core.db.orm.select().from(hkMeta).where(eq(hkMeta.key, VAPID_KEY_META)).all()).toHaveLength(1);
  });

  it('stores one subscription per session, replaced by the next PUT, and deletes it', async () => {
    const device = await core.push.subscribe(alice);
    const rows = await core.db.orm.select().from(hkPushSubscription).all();
    expect(rows).toEqual([expect.objectContaining({ personId: alice.personId, endpoint: device.endpoint, p256dh: device.keys.p256dh, failureCount: 0 })]);
    expect((await core.db.orm.select().from(hkMeta).where(eq(hkMeta.key, INSTANCE_ORIGIN_META)).get())?.value).toBe(ORIGIN);
    const replaced = await core.push.subscribe(alice);
    expect((await core.db.orm.select().from(hkPushSubscription).all()).map((r) => r.endpoint)).toEqual([replaced.endpoint]);
    expect((await core.request('/api/me/push', { method: 'DELETE', headers: { ...cookieHeader(alice.token), Origin: ORIGIN } })).status).toBe(204);
    expect(await core.db.orm.select().from(hkPushSubscription).all()).toEqual([]);
  });

  it('moves an endpoint to the newest session', async () => {
    const device = await core.push.subscribe(alice);
    await core.push.subscribe(bob, { endpoint: device.endpoint });
    expect(await core.db.orm.select({ personId: hkPushSubscription.personId }).from(hkPushSubscription).all()).toEqual([{ personId: bob.personId }]);
  });

  it('refuses subscriptions that are not on a known push service, or malformed', async () => {
    const put = (body: unknown) => core.request('/api/me/push', json(alice, body, 'PUT'));
    const keys = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' };
    for (const endpoint of ['http://fcm.googleapis.com/x', 'https://192.168.1.1/x', 'https://router.local/x', 'https://fcm.googleapis.com.evil.com/x']) {
      const res = await put({ endpoint, keys });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_body', reason: 'invalid_subscription' });
    }
    expect((await put({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: keys.p256dh } })).status).toBe(400);
    expect((await core.request('/api/me/push', { method: 'PUT', headers: { ...cookieHeader(alice.token), 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(403);
    expect((await core.request('/api/me/push', json({ token: 'x'.repeat(43) }, { endpoint: 'https://fcm.googleapis.com/x', keys }, 'PUT'))).status).toBe(401);
    expect(await core.db.orm.select().from(hkPushSubscription).all()).toEqual([]);
  });

  it('refuses turning notifications on or off while an admin views as someone, and sends nothing then', async () => {
    const admin = await makeAdmin(core, 'Grandma');
    await core.push.subscribe(admin);
    expect((await adminApi(core, admin, 'POST', '/view-as', { personId: alice.personId })).status).toBe(200);
    const keys = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' };
    const put = await core.request('/api/me/push', json(admin, { endpoint: 'https://fcm.googleapis.com/fcm/send/new', keys }, 'PUT'));
    expect(put.status).toBe(403);
    expect(await put.json()).toMatchObject({ error: 'view_as_read_only' });
    expect((await core.request('/api/me/push', { method: 'DELETE', headers: { ...cookieHeader(admin.token), Origin: ORIGIN } })).status).toBe(403);
    await core.push.subscribe(alice);
    const viewed = await core.request('/api/alerts/self', { headers: cookieHeader(admin.token) });
    expect(await viewed.json()).toEqual({ sent: 0, dropped: 0 });
    expect(core.notified).toEqual([]);
    expect(core.push.requests).toEqual([]);
  });

  it('does not close live sockets when a device turns notifications on', async () => {
    const socket = await core.live.connect(alice);
    await core.push.subscribe(alice);
    expect(socket.closed).toBeNull();
    socket.close();
  });

  it('removes the subscription when the session is revoked, signed out or the person disabled', async () => {
    const admin = await makeAdmin(core, 'Grandma');
    const count = async () => (await core.db.orm.select().from(hkPushSubscription).all()).length;
    await core.push.subscribe(alice);
    await core.push.subscribe(bob);
    const carol = await joinAs(core, 'Carol');
    await core.push.subscribe(carol);
    expect(await count()).toBe(3);
    expect((await core.request('/api/me/signout', { method: 'POST', headers: { ...cookieHeader(alice.token), Origin: ORIGIN } })).status).toBe(204);
    expect(await count()).toBe(2);
    const bobSession = (await core.db.orm.select().from(hkSession).where(eq(hkSession.personId, bob.personId)).get())!;
    expect((await adminApi(core, admin, 'POST', `/sessions/${bobSession.id}/revoke`)).status).toBe(200);
    expect(await count()).toBe(1);
    expect((await adminApi(core, admin, 'POST', `/people/${carol.personId}/disable`)).status).toBe(200);
    expect(await count()).toBe(0);
  });

  it('skips a subscription whose session was revoked without the framework, and housekeeping removes it', async () => {
    await core.push.subscribe(alice);
    const other = await joinAs(core, 'Dave');
    await core.push.subscribe(other);
    // A session revoked by hand, without going through the framework: sending skips it, housekeeping removes it.
    await core.db.orm.update(hkSession).set({ revokedAt: core.clock() }).where(eq(hkSession.personId, other.personId));
    expect(await notify(core, alice, { title: 'Hi', to: { people: [alice.personId, other.personId] } })).toEqual({ sent: 1, dropped: 0 });
    expect(core.push.requests).toHaveLength(1);
    await housekeeping.runHousekeeping(core.svc);
    expect((await core.db.orm.select().from(hkPushSubscription).all()).map((r) => r.personId)).toEqual([alice.personId]);
  });

  it('removes the subscription of a session that joining or pairing replaces on the device', async () => {
    const count = async () => (await core.db.orm.select().from(hkPushSubscription).all()).length;
    await core.push.subscribe(alice);
    const invite = await invites.createInvite(core.svc, bob.personId);
    expect((await postJoin(core, invite.token, cookieHeader(alice.token))).status).toBe(303);
    expect(await count()).toBe(0);
    const carol = await joinAs(core, 'Carol');
    await core.push.subscribe(carol);
    const codeRes = await core.request('/api/me/pair-code', { method: 'POST', headers: { Origin: ORIGIN, ...cookieHeader(bob.token) } });
    const { code } = (await codeRes.json()) as { code: string };
    const paired = await core.request('/pair', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded', ...cookieHeader(carol.token) },
      body: `code=${code}`,
    });
    expect(paired.status).toBe(303);
    expect(await count()).toBe(0);
  });

  it('sends to people by permission, by person, and to those matching both', async () => {
    const aliceDevice = await core.push.subscribe(alice);
    const bobDevice = await core.push.subscribe(bob);
    await core.push.subscribe(await joinAs(core, 'Carol'));
    expect(await notify(core, alice, { title: 'All home', to: { permissions: ['alerts.home'] } })).toEqual({ sent: 2, dropped: 0 });
    expect(await notify(core, alice, { title: 'Secure', to: { permissions: ['alerts.secure'] } })).toEqual({ sent: 1, dropped: 0 });
    expect(await notify(core, alice, { title: 'Just Alice', to: { people: [alice.personId] } })).toEqual({ sent: 1, dropped: 0 });
    expect(await notify(core, alice, { title: 'Both', to: { permissions: ['alerts.secure'], people: [alice.personId] } })).toEqual({ sent: 0, dropped: 0 });
    expect(await notify(core, alice, { title: 'Both', to: { permissions: ['alerts.home'], people: [bob.personId] } })).toEqual({ sent: 1, dropped: 0 });
    expect((await aliceDevice.received()).map((p) => p.title)).toEqual(['All home', 'Just Alice']);
    expect((await bobDevice.received()).map((p) => p.title)).toEqual(['All home', 'Secure', 'Both']);
  });

  it('follows permission changes: a denied permission stops notifications', async () => {
    await core.push.subscribe(bob);
    const admin = await makeAdmin(core, 'Grandma');
    expect((await adminApi(core, admin, 'PUT', `/people/${bob.personId}/overrides`, { permission: 'alerts.home', effect: 'deny' })).status).toBe(200);
    expect(await notify(core, alice, { title: 'Home', to: { permissions: ['alerts.home'] } })).toEqual({ sent: 0, dropped: 0 });
  });

  it('sends an encrypted payload with the app icon and the push headers', async () => {
    await people.setPersonApp(core.svc, alice.personId, 'notes');
    const device = await core.push.subscribe(alice);
    const res = await notify(core, alice, { title: 'Front door', body: 'Open for 10 minutes', url: '/apps/notes/?door=1', tag: 'lock.front_door', urgency: 'high', ttl: 3600, to: { people: [alice.personId] } });
    expect(res).toEqual({ sent: 1, dropped: 0 });
    const [payload] = await device.received();
    expect(payload).toEqual({ title: 'Front door', body: 'Open for 10 minutes', url: '/apps/notes/?door=1', tag: 'lock.front_door', icon: '/apps/notes/icon-512.png' });
    const request = core.push.requests[0]!;
    expect(request.headers).toMatchObject({
      'content-encoding': 'aes128gcm',
      'content-type': 'application/octet-stream',
      ttl: '3600',
      urgency: 'high',
      topic: await pushTopic('lock.front_door'),
    });
    const { publicKey } = (await (await core.request('/api/hk/push-key', { headers: cookieHeader(alice.token) })).json()) as { publicKey: string };
    const match = /^vapid t=([^,]+), k=(.+)$/.exec(request.headers.authorization!)!;
    expect(match[2]).toBe(publicKey);
    const claims = JSON.parse(new TextDecoder().decode(base64urlDecode(match[1]!.split('.')[1]!)!)) as { aud: string; sub: string };
    expect(claims).toMatchObject({ aud: 'https://fcm.googleapis.com', sub: ORIGIN });
    expect((await core.db.orm.select().from(hkPushSubscription).get())?.lastDeliveredAt).toBe(core.clock());
  });

  it('reuses the VAPID token per push service', async () => {
    await core.push.subscribe(alice);
    await core.push.subscribe(bob, { endpoint: 'https://web.push.apple.com/device-of-bob' });
    await notify(core, alice, { title: 'One', to: { permissions: ['alerts.home'] } });
    await notify(core, alice, { title: 'Two', to: { permissions: ['alerts.home'] } });
    const tokens = (host: string) => new Set(core.push.requests.filter((r) => r.endpoint.includes(host)).map((r) => r.headers.authorization));
    expect(tokens('fcm.googleapis.com').size).toBe(1);
    expect(tokens('push.apple.com').size).toBe(1);
    expect([...tokens('fcm.googleapis.com')][0]).not.toBe([...tokens('push.apple.com')][0]);
    core.clock.advance(PUSH_LIMITS.vapidCacheMs);
    await notify(core, alice, { title: 'Three', to: { people: [alice.personId] } });
    expect(tokens('fcm.googleapis.com').size).toBe(2);
  });

  it('deletes a subscription the push service says is gone, and counts other failures', async () => {
    await core.push.subscribe(alice);
    await core.push.subscribe(bob);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    core.push.answer((request) => (request.endpoint === core.push.requests[0]!.endpoint ? 410 : 500));
    expect(await notify(core, alice, { title: 'x', to: { permissions: ['alerts.home'] } })).toEqual({ sent: 0, dropped: 2 });
    const rows = await core.db.orm.select().from(hkPushSubscription).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.failureCount).toBe(1);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('answered 500');
    core.push.answer(404);
    await notify(core, alice, { title: 'x', to: { permissions: ['alerts.home'] } });
    expect(await core.db.orm.select().from(hkPushSubscription).all()).toEqual([]);
    warn.mockRestore();
  });

  it('caps notifications at 30 per person per module per hour, logging once', async () => {
    const device = await core.push.subscribe(alice);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 30; i++) expect(await notify(core, alice, { title: `n${i}`, to: { people: [alice.personId] } })).toEqual({ sent: 1, dropped: 0 });
    expect(await notify(core, alice, { title: 'too many', to: { people: [alice.personId] } })).toEqual({ sent: 0, dropped: 1 });
    expect(await notify(core, alice, { title: 'too many', to: { people: [alice.personId] } })).toEqual({ sent: 0, dropped: 1 });
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('notifications this hour'))).toHaveLength(1);
    expect(core.notified.at(-1)!.deliveries).toEqual([expect.objectContaining({ personId: alice.personId, outcome: 'capped' })]);
    expect(await device.received()).toHaveLength(30);
    core.clock.advance(60 * 60_000);
    expect(await notify(core, alice, { title: 'later', to: { people: [alice.personId] } })).toEqual({ sent: 1, dropped: 0 });
    warn.mockRestore();
  });

  it('sends to at most the platform\'s device limit per request, shared by every call in it', async () => {
    core = await makeCore({ modules: [alerts], apps, pushDeviceLimit: 2 });
    const people = await Promise.all(['A', 'B', 'C'].map((name) => joinAs(core, name, { permissions: ['alerts.home'] })));
    for (const person of people) await core.push.subscribe(person);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await notify(core, people[0]!, { title: 'x', to: { permissions: ['alerts.home'] } })).toEqual({ sent: 2, dropped: 1 });
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('may send to only 2 more');
    const twice = await core.request('/api/alerts/twice', json(people[0]!, { title: 'y', to: { people: [people[0]!.personId] } }));
    expect(await twice.json()).toEqual([{ sent: 1, dropped: 0 }, { sent: 1, dropped: 0 }]);
    const both = await core.request('/api/alerts/twice', json(people[0]!, { title: 'z', to: { people: [people[0]!.personId, people[1]!.personId] } }));
    expect(await both.json()).toEqual([{ sent: 2, dropped: 0 }, { sent: 0, dropped: 2 }]);
    expect(core.notified.at(-1)!.deliveries.map((d) => d.outcome)).toEqual(['over_limit', 'over_limit']);
    warn.mockRestore();
  });

  it('shares the device limit between the jobs of one tick', async () => {
    const burst = defineModule({
      id: 'burst',
      permissions: [{ id: 'burst.all', description: 'All' }],
      migrations: [],
      routes() {},
      jobs: ['one', 'two'].map((id) => ({ id, every: 1, run: async (ctx: JobContext) => void (results[id] = await ctx.notify({ title: id, to: { permissions: ['burst.all'] } })) })),
    });
    const results: Record<string, { sent: number; dropped: number }> = {};
    core = await makeCore({ modules: [burst], apps, pushDeviceLimit: 3 });
    for (const name of ['A', 'B']) await core.push.subscribe(await joinAs(core, name, { permissions: ['burst.all'] }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await core.jobs.tick()).sort()).toEqual(['burst/one', 'burst/two']);
    warn.mockRestore();
    expect(results.one!.sent + results.two!.sent).toBe(3);
    expect(results.one!.dropped + results.two!.dropped).toBe(1);
  });

  it('checks the allowlist again before sending', async () => {
    await core.push.subscribe(alice);
    await core.db.orm.update(hkPushSubscription).set({ endpoint: 'https://192.168.1.1/x' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await notify(core, alice, { title: 'x', to: { people: [alice.personId] } })).toEqual({ sent: 0, dropped: 1 });
    expect(core.push.requests).toEqual([]);
    expect(error.mock.calls.map((c) => String(c[0])).join('\n')).toContain('not a known push service');
    error.mockRestore();
  });

  it('runs through waitUntil in routes, so the response doesn\'t wait for the push service', async () => {
    const device = await core.push.subscribe(alice);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    core.push.answer(async () => {
      await gate;
      return 201;
    });
    const background: Promise<unknown>[] = [];
    const response = await core.app.fetch(new Request(ORIGIN + '/api/alerts/later', json(alice, {})), {
      platform: { clientIp: null, waitUntil: (promise) => background.push(promise) },
    });
    expect(response.status).toBe(200);
    expect(background).toHaveLength(1);
    let settled = false;
    void background[0]!.then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    release();
    await Promise.all(background);
    expect((await device.received()).map((p) => p.title)).toEqual(['Later']);
  });

  it('never follows a redirect from a push service', async () => {
    await core.push.subscribe(alice);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    core.push.answer(307);
    expect(await notify(core, alice, { title: 'x', to: { people: [alice.personId] } })).toEqual({ sent: 0, dropped: 1 });
    expect(core.push.requests.map((r) => r.redirect)).toEqual(['manual']);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('module alerts: the push service fcm.googleapis.com answered 307');
    expect((await core.db.orm.select().from(hkPushSubscription).get())?.failureCount).toBe(1);
    warn.mockRestore();
  });

  it('leaves out an app icon that would make the notification too large, instead of failing the send', async () => {
    const longIcon = { ...apps[0]!, icon: { ...apps[0]!.icon, src: `${'i'.repeat(300)}.png` } };
    core = await makeCore({ modules: [alerts], apps: [longIcon] });
    const carol = await joinAs(core, 'Carol');
    const device = await core.push.subscribe(carol);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const big = { title: '漢'.repeat(120), body: '漢'.repeat(1000), url: `/${'a'.repeat(511)}`, to: { people: [carol.personId] } };
    expect(await notify(core, carol, big)).toEqual({ sent: 1, dropped: 0 });
    expect(await notify(core, carol, { title: 'Small', to: { people: [carol.personId] } })).toEqual({ sent: 1, dropped: 0 });
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('without the app icon'))).toHaveLength(1);
    warn.mockRestore();
    const [first, second] = await device.received();
    expect(first!.icon).toBeUndefined();
    expect(second!.icon).toMatch(/^\/apps\/.+\.png$/);
  });

  it('keeps an https instance address when a development address subscribes, and warns once about a non-https one', async () => {
    const meta = async () => (await core.db.orm.select().from(hkMeta).where(eq(hkMeta.key, INSTANCE_ORIGIN_META)).get())?.value;
    await core.push.subscribe(alice);
    expect(await meta()).toBe(ORIGIN);
    const keys = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' };
    const local = await core.app.fetch(
      new Request('http://localhost:8787/api/me/push', { method: 'PUT', headers: { ...cookieHeader(bob.token), Origin: 'http://localhost:8787', 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/local', keys }) }),
      { platform: { clientIp: null, waitUntil: () => {} } },
    );
    expect(local.status).toBe(204);
    expect(await meta()).toBe(ORIGIN);
    await core.db.orm.update(hkMeta).set({ value: 'http://localhost:8787' }).where(eq(hkMeta.key, INSTANCE_ORIGIN_META));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await notify(core, alice, { title: 'a', to: { people: [alice.personId] } });
    await notify(core, alice, { title: 'b', to: { people: [alice.personId] } });
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('not https:'))).toHaveLength(1);
    warn.mockRestore();
    await core.push.subscribe(alice);
    expect(await meta()).toBe(ORIGIN);
  });

  it('ignores a push transport planted on Object.prototype', async () => {
    const key = Symbol.for('housekey.testPushTransport');
    const planted = { allowed: () => true, fetch: vi.fn() };
    (Object.prototype as Record<symbol, unknown>)[key] = planted;
    try {
      expect(pushTransportOf({})).not.toBe(planted);
      expect(pushTransportOf({}).allowed(new URL('https://192.168.1.1/x'))).toBe(false);
      expect(testPushTransportOption({})).toEqual({});
    } finally {
      delete (Object.prototype as Record<symbol, unknown>)[key];
    }
  });

  it('answers 500 for wrong options in a route, sending nothing', async () => {
    await core.push.subscribe(alice);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await core.request('/api/alerts/send', json(alice, { title: 'x', to: { permissions: ['notes.read'] } }))).status).toBe(500);
    expect(core.push.requests).toEqual([]);
    error.mockRestore();
  });

  it('works in secret routes, jobs and live sources', async () => {
    const aliceDevice = await core.push.subscribe(alice);
    const hook = await callSecretRoute(core, '/api/alerts/hook', { bearer: SECRET, json: { title: 'From a hook', to: { permissions: ['alerts.home'] } } });
    expect(await hook.json()).toEqual({ sent: 1, dropped: 0 });
    expect(bearerHeader(SECRET).Authorization).toContain('Bearer');
    expect(await core.jobs.tick()).toEqual(['alerts/remind']);
    await core.jobs.run('alerts', 'remind');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const socket = await core.live.connect(alice);
    socket.subscribe('alerts.state');
    await vi.waitFor(() => expect(sourceNotified).toEqual({ sent: 1, dropped: 0 }));
    await vi.waitFor(() => expect(error.mock.calls.map((c) => String(c[0])).join('\n')).toContain('notification dropped'));
    core.live.close();
    error.mockRestore();
    expect((await aliceDevice.received()).map((p) => p.title)).toEqual(['From a hook', 'From a job', 'From a job', 'From a source']);
    expect(core.notified.map((n) => n.module)).toEqual(['alerts', 'alerts', 'alerts', 'alerts']);
  });

  it('shows in the admin devices list which devices receive notifications', async () => {
    const admin = await makeAdmin(core, 'Grandma');
    await core.push.subscribe(alice);
    const { sessions } = (await (await adminApi(core, admin, 'GET', '/sessions')).json()) as { sessions: { personId: string; notifications: boolean }[] };
    expect(sessions.find((s) => s.personId === alice.personId)?.notifications).toBe(true);
    expect(sessions.find((s) => s.personId === bob.personId)?.notifications).toBe(false);
    const detail = (await (await adminApi(core, admin, 'GET', `/people/${alice.personId}`)).json()) as { sessions: { notifications: boolean }[] };
    expect(detail.sessions[0]?.notifications).toBe(true);
  });
});
