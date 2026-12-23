import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { hkAudit, hkPairCode, hkRate, hkSession, instanceKey, invites, ipBucket, pairing, people, sessions, type ServiceContext } from '@housekey/core/internal';
import { cookieHeader, joinAs, makeCore, ORIGIN, postJoin, sessionTokenFrom, type TestCore } from '../../testing/src/helpers';

let core: TestCore;

beforeEach(async () => {
  core = await makeCore();
});

const HOUR = 60 * 60 * 1000;

async function createCode(token: string) {
  return core.request('/api/me/pair-code', { method: 'POST', headers: { Origin: ORIGIN, ...cookieHeader(token) } });
}

async function newCode(token: string): Promise<string> {
  const res = await createCode(token);
  expect(res.status).toBe(200);
  return ((await res.json()) as { code: string }).code;
}

function redeem(code: string, options: { ip?: string | null; headers?: Record<string, string> } = {}) {
  return core.request(
    '/pair',
    {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded', ...options.headers },
      body: new URLSearchParams({ code }).toString(),
      redirect: 'manual',
    },
    { clientIp: options.ip === undefined ? '198.51.100.1' : options.ip },
  );
}

async function rateRows() {
  return core.svc.db.orm.select().from(hkRate);
}

async function liveCodes() {
  const rows = await core.svc.db.orm.select().from(hkPairCode);
  return rows.filter((r) => r.usedAt === null && r.expiresAt > core.clock.now);
}

/** A random source that returns the given 4-byte values first, then real randomness. */
function scriptedRandom(svc: ServiceContext, values: number[]): ServiceContext {
  const queue = [...values];
  return {
    ...svc,
    random: (length) => {
      if (length === 4 && queue.length > 0) {
        const n = queue.shift()!;
        return new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
      }
      return crypto.getRandomValues(new Uint8Array(length));
    },
  };
}

describe('POST /api/me/pair-code', () => {
  it('returns an 8-digit code valid for 10 minutes, stored only as an HMAC', async () => {
    const alice = await joinAs(core, 'Alice');
    const res = await createCode(alice.token);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const body = (await res.json()) as { code: string; expiresAt: number };
    expect(body.code).toMatch(/^[0-9]{8}$/);
    expect(body.expiresAt).toBe(core.clock.now + 10 * 60 * 1000);
    const [row] = await core.svc.db.orm.select().from(hkPairCode);
    expect(row?.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.personId).toBe(alice.personId);
    const dump = JSON.stringify([await core.svc.db.orm.select().from(hkPairCode), await core.svc.db.orm.select().from(hkAudit)]);
    expect(dump).not.toContain(body.code);
  });

  it('audits pair.create with the session details', async () => {
    const alice = await joinAs(core, 'Alice');
    await newCode(alice.token);
    const audit = await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'pair.create')).get();
    expect(audit?.actorPersonId).toBe(alice.personId);
    expect(JSON.parse(audit!.detail)).toMatchObject({ label: null, userAgent: null });
  });

  it('voids the previous code of the session when a new one is created', async () => {
    const alice = await joinAs(core, 'Alice');
    const first = await newCode(alice.token);
    await newCode(alice.token);
    expect(await liveCodes()).toHaveLength(1);
    expect((await redeem(first)).status).toBe(400);
  });

  it('allows 3 codes per session per hour, then 429 with Retry-After', async () => {
    const alice = await joinAs(core, 'Alice');
    for (let i = 0; i < 3; i++) {
      await newCode(alice.token);
      core.clock.advance(60_000);
    }
    const limited = await createCode(alice.token);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'rate_limited' });
    expect(limited.headers.get('Retry-After')).toBe(String((HOUR - 3 * 60_000) / 1000));
    core.clock.advance(HOUR - 3 * 60_000);
    expect((await createCode(alice.token)).status).toBe(200);
  });

  it('regenerates a code that collides with a live code', async () => {
    const alice = await joinAs(core, 'Alice');
    const bob = await joinAs(core, 'Bob');
    const aliceSession = (await core.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, alice.personId)).get())!;
    const bobSession = (await core.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, bob.personId)).get())!;
    const key = instanceKey(core.svc);
    const asActive = (s: typeof aliceSession) => ({ ...s, createdVia: s.createdVia, viewAsPersonId: null });
    const first = await pairing.createPairCode(scriptedRandom(core.svc, [12345678]), key, asActive(aliceSession));
    // 4_294_967_295 is rejected (above the uniform limit); 12345678 collides; 87654321 is used.
    const second = await pairing.createPairCode(scriptedRandom(core.svc, [4_294_967_295, 12345678, 87654321]), key, asActive(bobSession));
    expect(first).toMatchObject({ ok: true, code: '12345678' });
    expect(second).toMatchObject({ ok: true, code: '87654321' });
  });

  it('requires a session and the Origin check', async () => {
    expect((await core.request('/api/me/pair-code', { method: 'POST', headers: { Origin: ORIGIN } })).status).toBe(401);
    const alice = await joinAs(core, 'Alice');
    const res = await core.request('/api/me/pair-code', { method: 'POST', headers: cookieHeader(alice.token) });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'bad_origin' });
  });

  it('is refused while the session views as someone else', async () => {
    const admin = await joinAs(core, 'Admin');
    const alice = await people.createPerson(core.svc, { name: 'Alice' });
    await core.svc.db.orm.update(hkSession).set({ viewAsPersonId: alice.id }).where(eq(hkSession.personId, admin.personId));
    const res = await createCode(admin.token);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'view_as_read_only' });
  });
});

describe('POST /pair', () => {
  it('redeems a code (with spaces) into a new pair session for the same person', async () => {
    const alice = await joinAs(core, 'Alice');
    const code = await newCode(alice.token);
    const res = await redeem(`${code.slice(0, 4)} ${code.slice(4)}`, { headers: { 'User-Agent': 'iPhone app' } });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/');
    const token = sessionTokenFrom(res);
    const me = (await (await core.request('/api/me', { headers: cookieHeader(token) })).json()) as { person: { id: string } };
    expect(me.person.id).toBe(alice.personId);
    const sessions = await core.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, alice.personId));
    expect(sessions.map((s) => s.createdVia).sort()).toEqual(['invite', 'pair']);
    expect(sessions.every((s) => s.revokedAt === null)).toBe(true);
    const audit = await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'pair.redeem')).get();
    expect(audit?.actorPersonId).toBe(alice.personId);
  });

  it('sends no Clear-Site-Data when the code replaces a session the device had', async () => {
    const alice = await joinAs(core, 'Alice');
    const bob = await joinAs(core, 'Bob');
    for (const presented of [bob.token, 'Z'.repeat(43)]) {
      const res = await redeem(await newCode(alice.token), { headers: cookieHeader(presented) });
      expect(res.status).toBe(303);
      expect(res.headers.get('Clear-Site-Data')).toBeNull();
      expect(res.headers.getSetCookie()).toEqual([expect.stringMatching(/^__Host-hk_session=[A-Za-z0-9_-]{43};/)]);
    }
  });

  it('is single use', async () => {
    const alice = await joinAs(core, 'Alice');
    const code = await newCode(alice.token);
    expect((await redeem(code)).status).toBe(303);
    const again = await redeem(code);
    expect(again.status).toBe(400);
    expect(await again.text()).toContain('That code did not work');
  });

  it('creates exactly one session for 5 concurrent redemptions', async () => {
    const alice = await joinAs(core, 'Alice');
    const code = await newCode(alice.token);
    const statuses = (await Promise.all(Array.from({ length: 5 }, () => redeem(code)))).map((r) => r.status).sort();
    expect(statuses).toEqual([303, 400, 400, 400, 400]);
    const pairSessions = (await core.svc.db.orm.select().from(hkSession)).filter((s) => s.createdVia === 'pair');
    expect(pairSessions).toHaveLength(1);
  });

  it('rejects an expired code', async () => {
    const alice = await joinAs(core, 'Alice');
    const code = await newCode(alice.token);
    core.clock.advance(10 * 60 * 1000);
    expect((await redeem(code)).status).toBe(400);
  });

  it('accepts a code just before it expires', async () => {
    const alice = await joinAs(core, 'Alice');
    const code = await newCode(alice.token);
    core.clock.advance(10 * 60 * 1000 - 1);
    expect((await redeem(code)).status).toBe(303);
  });

  it('rejects a code whose issuing session was revoked', async () => {
    const alice = await joinAs(core, 'Alice');
    const code = await newCode(alice.token);
    const issuer = (await core.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, alice.personId)).get())!;
    await sessions.revokeSession(core.svc, issuer.id);
    expect((await redeem(code)).status).toBe(400);
    expect((await core.svc.db.orm.select().from(hkSession)).filter((s) => s.createdVia === 'pair')).toHaveLength(0);
  });

  it('rejects a code after the issuing device signs out', async () => {
    const alice = await joinAs(core, 'Alice');
    const code = await newCode(alice.token);
    const out = await core.request('/api/me/signout', { method: 'POST', headers: { Origin: ORIGIN, ...cookieHeader(alice.token) } });
    expect(out.status).toBe(204);
    expect((await redeem(code)).status).toBe(400);
  });

  it('rejects a code after the issuing device joins as someone else', async () => {
    const alice = await joinAs(core, 'Alice');
    const code = await newCode(alice.token);
    const bob = await people.createPerson(core.svc, { name: 'Bob' });
    const invite = await invites.createInvite(core.svc, bob.id);
    expect((await postJoin(core, invite.token, cookieHeader(alice.token))).status).toBe(303);
    expect((await redeem(code)).status).toBe(400);
  });

  it('rejects a code once the issuing session has expired', async () => {
    const alice = await joinAs(core, 'Alice');
    const code = await newCode(alice.token);
    await core.svc.db.orm.update(hkSession).set({ expiresAt: core.clock.now }).where(eq(hkSession.personId, alice.personId));
    expect((await redeem(code)).status).toBe(400);
  });

  it("rejects a disabled person's code", async () => {
    const alice = await joinAs(core, 'Alice');
    const code = await newCode(alice.token);
    await people.disablePerson(core.svc, alice.personId);
    expect((await redeem(code)).status).toBe(400);
  });

  it('rejects malformed codes and other content types as failures', async () => {
    for (const code of ['', '1234567', '123456789', 'abcdefgh']) expect((await redeem(code)).status).toBe(400);
    const json = await core.request('/pair', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: '12345678' }),
    });
    expect(json.status).toBe(400);
  });

  it('requires the Origin check', async () => {
    const res = await core.request('/pair', { method: 'POST', body: 'code=12345678', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    expect(res.status).toBe(403);
  });

  it('per IP bucket: 10 failures an hour, then 429 with Retry-After and no more writes', async () => {
    const alice = await joinAs(core, 'Alice');
    const code = await newCode(alice.token);
    for (let i = 0; i < 10; i++) {
      expect((await redeem('00000000', { ip: '198.51.100.7' })).status).toBe(400);
      core.clock.advance(1000);
    }
    const before = JSON.stringify(await rateRows());
    const limited = await redeem(code, { ip: '198.51.100.7' });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe(String(HOUR / 1000 - 10));
    expect(await limited.text()).toContain('Too many attempts');
    expect(JSON.stringify(await rateRows())).toBe(before);
    // Another address is not affected, and the code is still live.
    expect((await redeem(code, { ip: '198.51.100.8' })).status).toBe(303);
  });

  it('never lets a parallel burst past the per-IP limit', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => redeem('00000000', { ip: '198.51.100.20' })));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 400)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(10);
    expect((await rateRows()).find((r) => r.key.startsWith('pair:ip:'))?.count).toBe(10);
    expect((await rateRows()).find((r) => r.key === 'pair:global')?.count).toBe(10);
  });

  it('gives the slot back after a successful redeem', async () => {
    const alice = await joinAs(core, 'Alice');
    expect((await redeem(await newCode(alice.token), { ip: '198.51.100.21' })).status).toBe(303);
    expect((await rateRows()).every((r) => r.count === 0)).toBe(true);
  });

  it('starts a new window after an hour', async () => {
    for (let i = 0; i < 10; i++) await redeem('00000000', { ip: '198.51.100.9' });
    expect((await redeem('00000000', { ip: '198.51.100.9' })).status).toBe(429);
    core.clock.advance(HOUR);
    expect((await redeem('00000000', { ip: '198.51.100.9' })).status).toBe(400);
  });

  it('puts IPv6 addresses of one /64 in the same bucket', async () => {
    for (let i = 0; i < 10; i++) {
      expect((await redeem('00000000', { ip: `2001:db8:1:2:${i.toString(16)}::${i + 1}` })).status).toBe(400);
    }
    expect((await redeem('00000000', { ip: '2001:db8:1:2:ffff:ffff:ffff:ffff' })).status).toBe(429);
    expect((await redeem('00000000', { ip: '2001:db8:1:3::1' })).status).toBe(400);
    const ipKeys = (await rateRows()).filter((r) => r.key.startsWith('pair:ip:'));
    expect(ipKeys).toHaveLength(2);
    expect(ipKeys.every((r) => /^pair:ip:[0-9a-f]{32}$/.test(r.key))).toBe(true);
  });

  it('voids every live code when global failures reach the threshold, without a pause', async () => {
    const alice = await joinAs(core, 'Alice');
    const bob = await joinAs(core, 'Bob');
    await newCode(alice.token);
    await newCode(bob.token);
    for (let i = 0; i < 49; i++) await redeem('00000000', { ip: `203.0.113.${i}` });
    expect(await liveCodes()).toHaveLength(2);
    await redeem('00000000', { ip: '192.0.2.1' });
    expect(await liveCodes()).toHaveLength(0);

    const globalBefore = (await rateRows()).find((r) => r.key === 'pair:global');
    expect(globalBefore?.count).toBe(50);
    // Pairing still works with a fresh code; failures past the threshold keep voiding but stop counting globally.
    const fresh = await newCode(alice.token);
    await redeem('00000000', { ip: '192.0.2.2' });
    expect(await liveCodes()).toHaveLength(0);
    expect((await rateRows()).find((r) => r.key === 'pair:global')?.count).toBe(50);
    expect((await redeem(fresh, { ip: '192.0.2.3' })).status).toBe(400);
    const another = await newCode(bob.token);
    expect((await redeem(another, { ip: '192.0.2.3' })).status).toBe(303);
  });

  it('treats a missing client IP as one "unknown" bucket', async () => {
    for (let i = 0; i < 10; i++) await redeem('00000000', { ip: null });
    expect((await redeem('00000000', { ip: null })).status).toBe(429);
  });
});

describe('ipBucket', () => {
  it('keeps IPv4 addresses whole and cuts IPv6 to /64', () => {
    expect(ipBucket('198.51.100.7')).toBe('198.51.100.7');
    expect(ipBucket(null)).toBe('unknown');
    expect(ipBucket('2001:DB8:0001:0002:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(ipBucket('2001:db8:1:2::')).toBe('2001:db8:1:2::/64');
    expect(ipBucket('::1')).toBe('0:0:0:0::/64');
    expect(ipBucket('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(ipBucket('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });
});

describe('pair code helpers', () => {
  it('normalises spaces and dashes and rejects anything but 8 digits', () => {
    expect(pairing.normalizePairCode('1234 5678')).toBe('12345678');
    expect(pairing.normalizePairCode('1234-5678')).toBe('12345678');
    expect(pairing.normalizePairCode('1234567')).toBeNull();
    expect(pairing.normalizePairCode('1234567x')).toBeNull();
  });

  it('generates zero-padded 8-digit codes', () => {
    const svc = scriptedRandom(core.svc, [42]);
    expect(pairing.randomPairCode(svc)).toBe('00000042');
  });
});
