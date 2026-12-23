import { beforeEach, describe, expect, it } from 'vitest';
import { DAY_MS, hkAudit, hkInvite, hkPerson, hkSession, housekeeping, invites, people, sha256Hex } from '@housekey/core/internal';
import { eq } from 'drizzle-orm';
import { cookieHeader, makeCore, ORIGIN, postJoin, sessionTokenFrom, type TestCore } from '../../testing/src/helpers';

let core: TestCore;

beforeEach(async () => {
  core = await makeCore();
});

async function inviteFor(name: string) {
  const person = await people.createPerson(core.svc, { name });
  const invite = await invites.createInvite(core.svc, person.id);
  return { person, invite };
}

async function inviteRow(id: string) {
  return core.svc.db.orm.select().from(hkInvite).where(eq(hkInvite.id, id)).get();
}

async function sessionCount(personId?: string): Promise<number> {
  const rows = await core.svc.db.orm.select({ id: hkSession.id }).from(hkSession).where(personId ? eq(hkSession.personId, personId) : undefined);
  return rows.length;
}

describe('GET /join/:token', () => {
  it('shows the join page without consuming the invite', async () => {
    const { invite } = await inviteFor('Alice');
    const res = await core.request(`/join/${invite.token}`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('Hi Alice');
    expect(body).toContain('<form method="post">');
    expect(body).not.toContain(invite.token);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Referrer-Policy')).toBe('same-origin');
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
    expect(res.headers.get('Content-Security-Policy')).toContain("form-action 'self'");
    const row = await inviteRow(invite.id);
    expect(row?.usedAt).toBeNull();
    expect(row?.usedBySessionId).toBeNull();
    expect(await sessionCount()).toBe(0);
  });

  it('HEAD behaves like GET and does not consume the invite', async () => {
    const { invite } = await inviteFor('Alice');
    const res = await core.request(`/join/${invite.token}`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect((await inviteRow(invite.id))?.usedAt).toBeNull();
  });

  it('escapes the person name', async () => {
    const { invite } = await inviteFor('"><img src=x onerror=alert(1)>');
    const body = await (await core.request(`/join/${invite.token}`)).text();
    expect(body).toContain('Hi &quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
    expect(body).not.toContain('<img');
  });

  it('shows open-in-browser guidance in in-app browsers only', async () => {
    const { invite } = await inviteFor('Alice');
    const whatsapp = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 WhatsApp/2.24.1';
    const safari =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
    const inApp = await (await core.request(`/join/${invite.token}`, { headers: { 'User-Agent': whatsapp } })).text();
    const normal = await (await core.request(`/join/${invite.token}`, { headers: { 'User-Agent': safari } })).text();
    expect(inApp).toContain('class="hk-notice"');
    expect(normal).not.toContain('class="hk-notice"');
  });

  it('answers the same neutral 410 for unknown and malformed tokens', async () => {
    for (const token of ['A'.repeat(43), 'short', '%3Cscript%3E']) {
      const res = await core.request(`/join/${token}`);
      expect(res.status).toBe(410);
      expect(await res.text()).toContain('This link no longer works');
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    }
  });

  it('uses the instance locale', async () => {
    const nlCore = await makeCore({ locale: 'nl' });
    const person = await people.createPerson(nlCore.svc, { name: 'Oma' });
    const invite = await invites.createInvite(nlCore.svc, person.id);
    const body = await (await nlCore.request(`/join/${invite.token}`)).text();
    expect(body).toContain('<html lang="nl">');
    expect(body).toContain('Hoi Oma');
    expect(body).toContain('Meedoen');
  });
});

describe('GET /join/:token after the invite was used', () => {
  async function used(name: string) {
    const { person, invite } = await inviteFor(name);
    const res = await postJoin(core, invite.token);
    return { person, invite, session: sessionTokenFrom(res) };
  }

  async function expectUsedPage(res: Response) {
    expect(res.status).toBe(410);
    const body = await res.text();
    expect(body).toContain('<h1>This link has already been used</h1>');
    expect(body).toContain('open the app from your home screen');
    expect(body).not.toContain('Alice');
    // A dead session's cookie may be cleared, but none is ever set.
    expect(res.headers.get('Set-Cookie') ?? '').not.toMatch(/hk_session=[^;]/);
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
  }

  async function expectGonePage(res: Response) {
    expect(res.status).toBe(410);
    expect(await res.text()).toContain('This link no longer works');
    expect(res.headers.get('Set-Cookie')).toBeNull();
  }

  it("sends a browser signed in as the invite's person to the app", async () => {
    const { invite, session } = await used('Alice');
    const res = await core.request(`/join/${invite.token}`, { headers: cookieHeader(session) });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(await sessionCount()).toBe(1);
  });

  it('also from another of that person’s devices, and after the invite would have expired', async () => {
    const { person, invite } = await used('Alice');
    const other = await invites.createInvite(core.svc, person.id);
    const tablet = sessionTokenFrom(await postJoin(core, other.token));
    core.clock.advance(30 * DAY_MS);
    const res = await core.request(`/join/${invite.token}`, { headers: cookieHeader(tablet) });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/');
  });

  it('still leads back in after housekeeping, months after joining', async () => {
    const { invite, session } = await used('Alice');
    core.clock.advance(200 * DAY_MS);
    await housekeeping.runHousekeeping(core.svc);
    const res = await core.request(`/join/${invite.token}`, { headers: cookieHeader(session) });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/');
  });

  it('tells a signed-out browser that the link was used, without a name', async () => {
    const { invite } = await used('Alice');
    await expectUsedPage(await core.request(`/join/${invite.token}`));
    expect(await sessionCount()).toBe(1);
  });

  it('shows a browser signed in as someone else the page it always did, and switches nothing', async () => {
    const { invite } = await used('Alice');
    const bob = await used('Bob');
    const res = await core.request(`/join/${invite.token}`, { headers: cookieHeader(bob.session) });
    await expectGonePage(res);
    const me = await core.request('/api/me', { headers: cookieHeader(bob.session) });
    expect(((await me.json()) as { person: { name: string } }).person.name).toBe('Bob');
  });

  it("treats a disabled person's session as signed out", async () => {
    const { person, invite, session } = await used('Alice');
    await core.svc.db.orm.update(hkPerson).set({ disabledAt: core.clock.now }).where(eq(hkPerson.id, person.id));
    await expectUsedPage(await core.request(`/join/${invite.token}`, { headers: cookieHeader(session) }));
  });

  it('treats a revoked device as signed out', async () => {
    const { person, invite, session } = await used('Alice');
    await core.svc.db.orm.update(hkSession).set({ revokedAt: core.clock.now }).where(eq(hkSession.personId, person.id));
    await expectUsedPage(await core.request(`/join/${invite.token}`, { headers: cookieHeader(session) }));
  });

  it('keeps the old page for unknown, expired and revoked links, signed in or not', async () => {
    const { person, session } = await used('Alice');
    const revoked = await invites.createInvite(core.svc, person.id);
    await invites.revokeInvite(core.svc, revoked.id);
    const { invite: expired } = await inviteFor('Bob');
    core.clock.advance(7 * DAY_MS);
    for (const token of ['A'.repeat(43), revoked.token, expired.token]) {
      await expectGonePage(await core.request(`/join/${token}`));
      await expectGonePage(await core.request(`/join/${token}`, { headers: cookieHeader(session) }));
    }
  });

  it('uses the instance locale', async () => {
    const nlCore = await makeCore({ locale: 'nl' });
    const person = await people.createPerson(nlCore.svc, { name: 'Oma' });
    const invite = await invites.createInvite(nlCore.svc, person.id);
    await postJoin(nlCore, invite.token);
    const body = await (await nlCore.request(`/join/${invite.token}`)).text();
    expect(body).toContain('<h1>Deze link is al gebruikt</h1>');
    expect(body).toContain('open dan de app vanaf je beginscherm');
  });
});

describe('POST /join/:token', () => {
  it('redeems the invite, sets the session cookie and redirects to /', async () => {
    const { person, invite } = await inviteFor('Alice');
    const res = await postJoin(core, invite.token, { 'User-Agent': 'TestBrowser/1.0 ' + 'x'.repeat(400) });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/');
    const token = sessionTokenFrom(res);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const row = await inviteRow(invite.id);
    expect(row?.usedAt).toBe(core.clock.now);
    const session = await core.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, person.id)).get();
    expect(session?.id).toBe(row?.usedBySessionId);
    expect(session?.createdVia).toBe('invite');
    expect(session?.userAgent).toHaveLength(256);
    expect(session?.expiresAt).toBe(core.clock.now + 400 * DAY_MS);
  });

  // Chrome on a phone holds a response with Clear-Site-Data for minutes; the page clears instead.
  it('sends no Clear-Site-Data when a join replaces a live or a dead session cookie, only the new cookie', async () => {
    const { invite } = await inviteFor('Alice');
    const first = await postJoin(core, invite.token);
    expect(first.headers.get('Clear-Site-Data')).toBeNull();
    const bob = await inviteFor('Bob');
    const replacing = await postJoin(core, bob.invite.token, cookieHeader(sessionTokenFrom(first)));
    expect(replacing.status).toBe(303);
    expect(replacing.headers.get('Clear-Site-Data')).toBeNull();
    const dora = await inviteFor('Dora');
    const overDead = await postJoin(core, dora.invite.token, cookieHeader('Z'.repeat(43)));
    expect(overDead.status).toBe(303);
    expect(overDead.headers.get('Clear-Site-Data')).toBeNull();
    expect(overDead.headers.getSetCookie()).toEqual([expect.stringMatching(/^__Host-hk_session=[A-Za-z0-9_-]{43};/)]);
  });

  it('sets the cookie with the exact attributes', async () => {
    const { invite } = await inviteFor('Alice');
    const res = await postJoin(core, invite.token);
    const cookie = res.headers.get('Set-Cookie')!;
    const [pair, ...attributes] = cookie.split(';').map((p) => p.trim());
    expect(pair).toMatch(/^__Host-hk_session=[A-Za-z0-9_-]{43}$/);
    expect(attributes.sort()).toEqual(['HttpOnly', 'Max-Age=34560000', 'Path=/', 'SameSite=Lax', 'Secure']);
    expect(cookie).not.toMatch(/Domain=/i);
  });

  it('stores tokens only hashed', async () => {
    const { invite } = await inviteFor('Alice');
    const token = sessionTokenFrom(await postJoin(core, invite.token));
    const inviteRowData = await inviteRow(invite.id);
    expect(inviteRowData?.tokenHash).toBe(await sha256Hex(invite.token));
    const session = await core.svc.db.orm.select().from(hkSession).get();
    expect(session?.tokenHash).toBe(await sha256Hex(token));
    const dump = JSON.stringify([
      await core.svc.db.orm.select().from(hkInvite),
      await core.svc.db.orm.select().from(hkSession),
      await core.svc.db.orm.select().from(hkAudit),
      await core.svc.db.orm.select().from(hkPerson),
    ]);
    expect(dump).not.toContain(invite.token);
    expect(dump).not.toContain(token);
  });

  it('is single use: a second POST gets 410', async () => {
    const { invite } = await inviteFor('Alice');
    expect((await postJoin(core, invite.token)).status).toBe(303);
    const second = await postJoin(core, invite.token);
    expect(second.status).toBe(410);
    expect(second.headers.get('Set-Cookie')).toBeNull();
    expect(await sessionCount()).toBe(1);
  });

  it('creates exactly one session for 5 concurrent POSTs', async () => {
    const { person, invite } = await inviteFor('Alice');
    const responses = await Promise.all(Array.from({ length: 5 }, () => postJoin(core, invite.token)));
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([303, 410, 410, 410, 410]);
    expect(await sessionCount(person.id)).toBe(1);
    const audits = await core.svc.db.orm.select().from(hkAudit).where(eq(hkAudit.action, 'invite.redeem'));
    expect(audits).toHaveLength(1);
  });

  it('rejects an expired invite', async () => {
    const { invite } = await inviteFor('Alice');
    core.clock.advance(7 * DAY_MS);
    expect((await core.request(`/join/${invite.token}`)).status).toBe(410);
    expect((await postJoin(core, invite.token)).status).toBe(410);
    expect(await sessionCount()).toBe(0);
  });

  it('accepts an invite just before it expires', async () => {
    const { invite } = await inviteFor('Alice');
    core.clock.advance(7 * DAY_MS - 1);
    expect((await postJoin(core, invite.token)).status).toBe(303);
  });

  it('rejects a revoked invite', async () => {
    const { invite } = await inviteFor('Alice');
    expect(await invites.revokeInvite(core.svc, invite.id)).toBe(true);
    expect((await core.request(`/join/${invite.token}`)).status).toBe(410);
    expect((await postJoin(core, invite.token)).status).toBe(410);
    expect(await sessionCount()).toBe(0);
  });

  it("rejects a disabled person's invite and creates no session", async () => {
    const { person, invite } = await inviteFor('Alice');
    // Disable without revoking the invite, to exercise the check inside the claim itself.
    await core.svc.db.orm.update(hkPerson).set({ disabledAt: core.clock.now }).where(eq(hkPerson.id, person.id));
    expect((await core.request(`/join/${invite.token}`)).status).toBe(410);
    expect((await postJoin(core, invite.token)).status).toBe(410);
    expect(await sessionCount()).toBe(0);
  });

  it('disabling a person revokes their invites', async () => {
    const { person, invite } = await inviteFor('Alice');
    await people.disablePerson(core.svc, person.id);
    expect((await inviteRow(invite.id))?.revokedAt).toBe(core.clock.now);
    expect((await postJoin(core, invite.token)).status).toBe(410);
  });

  it('a new invite revokes the previous one', async () => {
    const { person, invite: first } = await inviteFor('Alice');
    const second = await invites.createInvite(core.svc, person.id);
    expect((await inviteRow(first.id))?.revokedAt).not.toBeNull();
    expect((await postJoin(core, first.token)).status).toBe(410);
    expect((await postJoin(core, second.token)).status).toBe(303);
  });

  it('does not revoke the person’s other sessions', async () => {
    const { person, invite } = await inviteFor('Alice');
    await postJoin(core, invite.token);
    const next = await invites.createInvite(core.svc, person.id);
    await postJoin(core, next.token);
    const sessions = await core.svc.db.orm.select().from(hkSession).where(eq(hkSession.personId, person.id));
    expect(sessions).toHaveLength(2);
    expect(sessions.every((s) => s.revokedAt === null)).toBe(true);
  });

  it('audits invite creation and redemption without secrets', async () => {
    const { person, invite } = await inviteFor('Alice');
    await postJoin(core, invite.token);
    const rows = await core.svc.db.orm.select().from(hkAudit);
    const redeem = rows.find((r) => r.action === 'invite.redeem');
    expect(redeem?.target).toBe(invite.id);
    expect(redeem?.actorPersonId).toBe(person.id);
    expect(rows.some((r) => r.action === 'invite.create' && r.target === invite.id)).toBe(true);
  });

  it.each([
    ['missing Origin', {}],
    ['null Origin', { Origin: 'null' }],
    ['foreign Origin', { Origin: 'https://evil.test' }],
    ['other scheme', { Origin: 'http://hk.test' }],
  ])('rejects %s with 403 bad_origin and leaves the invite unused', async (_label, headers: Record<string, string>) => {
    const { invite } = await inviteFor('Alice');
    const res = await core.request(`/join/${invite.token}`, { method: 'POST', headers });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'bad_origin' });
    expect((await inviteRow(invite.id))?.usedAt).toBeNull();
  });

  it('accepts the exact request origin', async () => {
    const { invite } = await inviteFor('Alice');
    const res = await core.request(`/join/${invite.token}`, { method: 'POST', headers: { Origin: ORIGIN } });
    expect(res.status).toBe(303);
  });
});

describe('createInvite', () => {
  it('accepts 1 to 30 days and rejects anything else', async () => {
    const person = await people.createPerson(core.svc, { name: 'Bob' });
    const one = await invites.createInvite(core.svc, person.id, { days: 1 });
    expect(one.expiresAt).toBe(core.clock.now + DAY_MS);
    const thirty = await invites.createInvite(core.svc, person.id, { days: 30 });
    expect(thirty.expiresAt).toBe(core.clock.now + 30 * DAY_MS);
    for (const days of [0, 31, 1.5, -1]) {
      await expect(invites.createInvite(core.svc, person.id, { days })).rejects.toThrow(/1 to 30 days/);
    }
  });
});
