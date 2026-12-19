import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  claimThenInsertSession,
  hkAudit,
  hkInvite,
  hkPairCode,
  hkPerson,
  hkSession,
  invites,
  newId,
  people,
  sha256Hex,
} from '@housekey/core/internal';
import { sql } from 'drizzle-orm';
import { cookieHeader, joinAs, makeCore, postJoin, sessionTokenFrom, type TestCore } from '../../../test/support/helpers';

let core: TestCore;

beforeEach(async () => {
  core = await makeCore();
});

async function session(token: string) {
  return core.svc.db.orm.select().from(hkSession).where(eq(hkSession.tokenHash, await sha256Hex(token))).get();
}

async function redeemAudit(action: string) {
  const rows = await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, action));
  return rows.map((r) => JSON.parse(r.detail) as Record<string, unknown>);
}

describe('joining on a device that already holds a session', () => {
  it("revokes the other person's session the cookie carried", async () => {
    const bob = await joinAs(core, 'Bob');
    const alice = await people.createPerson(core.svc, { name: 'Alice' });
    const invite = await invites.createInvite(core.svc, alice.id);
    const res = await postJoin(core, invite.token, cookieHeader(bob.token));
    expect(res.status).toBe(303);
    const old = await session(bob.token);
    expect(old?.revokedAt).toBe(core.clock.now);
    const fresh = await session(sessionTokenFrom(res));
    expect(fresh?.personId).toBe(alice.id);
    const details = await redeemAudit('invite.redeem');
    expect(details.at(-1)).toEqual({ sessionId: fresh?.id, replacedSessionId: old?.id });
  });

  it("revokes the same person's old session when they rejoin", async () => {
    const alice = await joinAs(core, 'Alice');
    const invite = await invites.createInvite(core.svc, alice.personId);
    const res = await postJoin(core, invite.token, cookieHeader(alice.token));
    expect(res.status).toBe(303);
    expect((await session(alice.token))?.revokedAt).toBe(core.clock.now);
    expect((await session(sessionTokenFrom(res)))?.revokedAt).toBeNull();
  });

  it('revokes nothing when the claim fails', async () => {
    const bob = await joinAs(core, 'Bob');
    const res = await postJoin(core, 'A'.repeat(43), cookieHeader(bob.token));
    expect(res.status).toBe(410);
    const alice = await people.createPerson(core.svc, { name: 'Alice' });
    const invite = await invites.createInvite(core.svc, alice.id);
    await invites.revokeInvite(core.svc, invite.id);
    expect((await postJoin(core, invite.token, cookieHeader(bob.token))).status).toBe(410);
    expect((await session(bob.token))?.revokedAt).toBeNull();
  });

  it('leaves sessions on other devices alone and records no replaced session without a cookie', async () => {
    const alice = await joinAs(core, 'Alice');
    const invite = await invites.createInvite(core.svc, alice.personId);
    expect((await postJoin(core, invite.token)).status).toBe(303);
    expect((await session(alice.token))?.revokedAt).toBeNull();
    expect(Object.keys((await redeemAudit('invite.redeem')).at(-1)!)).toEqual(['sessionId']);
  });

  it('also applies to pairing', async () => {
    const alice = await joinAs(core, 'Alice');
    const bob = await joinAs(core, 'Bob');
    const codeRes = await core.request('/api/me/pair-code', { method: 'POST', headers: { Origin: 'https://hk.test', ...cookieHeader(alice.token) } });
    const { code } = (await codeRes.json()) as { code: string };
    const res = await core.request('/pair', {
      method: 'POST',
      headers: { Origin: 'https://hk.test', 'Content-Type': 'application/x-www-form-urlencoded', ...cookieHeader(bob.token) },
      body: `code=${code}`,
    });
    expect(res.status).toBe(303);
    const old = await session(bob.token);
    expect(old?.revokedAt).toBe(core.clock.now);
    expect((await redeemAudit('pair.redeem')).at(-1)).toMatchObject({ replacedSessionId: old?.id });
  });
});

describe('claim helper', () => {
  async function insertPairCode(personId: string, codeHash: string, createdAt: number) {
    const id = newId();
    const issuer = newId();
    await core.svc.db.orm.insert(hkSession).values({
      id: issuer,
      personId,
      tokenHash: await sha256Hex(issuer),
      createdAt,
      lastSeenAt: createdAt,
      expiresAt: core.clock.now + 86_400_000,
      createdVia: 'invite',
    });
    await core.svc.db.orm.insert(hkPairCode).values({
      id,
      personId,
      issuedBySessionId: issuer,
      codeHash,
      createdAt,
      expiresAt: core.clock.now + 600_000,
    });
    return id;
  }

  function claimPair(codeHash: string) {
    return claimThenInsertSession(core.svc, {
      table: hkPairCode,
      where: (now) => sql`${hkPairCode.codeHash} = ${codeHash} AND ${hkPairCode.expiresAt} > ${now}`,
      createdVia: 'pair',
      userAgent: null,
      auditAction: 'pair.redeem',
    });
  }

  it('claims exactly one of two colliding live codes, the oldest, and the other stays live', async () => {
    const alice = await people.createPerson(core.svc, { name: 'Alice' });
    const bob = await people.createPerson(core.svc, { name: 'Bob' });
    const older = await insertPairCode(bob.id, 'same-hash', core.clock.now - 1000);
    const newer = await insertPairCode(alice.id, 'same-hash', core.clock.now);
    const first = await claimPair('same-hash');
    expect(first?.personId).toBe(bob.id);
    const rows = await core.svc.db.orm.select().from(hkPairCode);
    expect(rows.find((r) => r.id === older)?.usedBySessionId).toBe(first?.sessionId);
    expect(rows.find((r) => r.id === newer)?.usedAt).toBeNull();
    const second = await claimPair('same-hash');
    expect(second?.personId).toBe(alice.id);
    expect(await claimPair('same-hash')).toBeNull();
  });

  it("skips a disabled person's code and claims the enabled one", async () => {
    const alice = await people.createPerson(core.svc, { name: 'Alice' });
    const bob = await people.createPerson(core.svc, { name: 'Bob' });
    const disabled = await insertPairCode(bob.id, 'h', core.clock.now - 1000);
    await core.svc.db.orm.update(hkPerson).set({ disabledAt: core.clock.now }).where(eq(hkPerson.id, bob.id));
    await insertPairCode(alice.id, 'h', core.clock.now);
    expect((await claimPair('h'))?.personId).toBe(alice.id);
    const row = (await core.svc.db.orm.select().from(hkPairCode)).find((r) => r.id === disabled);
    expect(row?.usedAt).toBeNull();
  });

  it("leaves a disabled person's unrevoked invite unused", async () => {
    const alice = await people.createPerson(core.svc, { name: 'Alice' });
    const invite = await invites.createInvite(core.svc, alice.id);
    await core.svc.db.orm.update(hkPerson).set({ disabledAt: core.clock.now }).where(eq(hkPerson.id, alice.id));
    expect((await postJoin(core, invite.token)).status).toBe(410);
    const row = await core.svc.db.orm.select().from(hkInvite).where(eq(hkInvite.id, invite.id)).get();
    expect(row?.usedAt).toBeNull();
    expect(row?.usedBySessionId).toBeNull();
  });
});
