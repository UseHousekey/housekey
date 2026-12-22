import { and, desc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import { newId, newToken, sha256Hex } from '../crypto.js';
import { hkAudit, hkInvite, hkPerson, hkSession } from '../schema.js';
import { auditInsert } from './audit.js';
import { claimThenInsertSession, type ClaimedSession } from './claim.js';
import { DAY_MS, type ServiceContext } from './context.js';
import { ValidationError } from './errors.js';

export const DEFAULT_INVITE_DAYS = 7;
export const MIN_INVITE_DAYS = 1;
export const MAX_INVITE_DAYS = 30;

export interface CreatedInvite {
  id: string;
  personId: string;
  /** Plaintext token, returned once for the join URL `/join/<token>` and never stored. */
  token: string;
  expiresAt: number;
}

/**
 * Creates an invite and revokes the person's other unused invites (one live invite per person).
 */
export async function createInvite(
  svc: ServiceContext,
  personId: string,
  options: { days?: number; actorPersonId?: string | null } = {},
): Promise<CreatedInvite> {
  const days = options.days ?? DEFAULT_INVITE_DAYS;
  if (!Number.isInteger(days) || days < MIN_INVITE_DAYS || days > MAX_INVITE_DAYS) {
    throw new ValidationError(`Invite validity must be ${MIN_INVITE_DAYS} to ${MAX_INVITE_DAYS} days`, 'invite_days');
  }
  const now = svc.clock();
  const token = newToken(svc.random);
  const invite = {
    id: newId(svc.random),
    personId,
    tokenHash: await sha256Hex(token),
    createdAt: now,
    expiresAt: now + days * DAY_MS,
  };
  await svc.db.batch([
    svc.db.orm
      .update(hkInvite)
      .set({ revokedAt: now })
      .where(and(eq(hkInvite.personId, personId), isNull(hkInvite.usedAt), isNull(hkInvite.revokedAt))),
    svc.db.orm.insert(hkInvite).values(invite),
    auditInsert(svc, { actorPersonId: options.actorPersonId ?? null, action: 'invite.create', target: invite.id, detail: { personId, days } }),
  ]);
  return { id: invite.id, personId, token, expiresAt: invite.expiresAt };
}

export async function revokeInvite(svc: ServiceContext, inviteId: string, actorPersonId: string | null = null): Promise<boolean> {
  const now = svc.clock();
  const live = and(eq(hkInvite.id, inviteId), isNull(hkInvite.usedAt), isNull(hkInvite.revokedAt));
  const [, rows] = await svc.db.batch([
    svc.db.orm.run(sql`INSERT INTO ${hkAudit} (id, at, actor_person_id, action, target, detail)
      SELECT ${newId(svc.random)}, ${now}, ${actorPersonId}, 'invite.revoke', ${inviteId}, json_object('personId', person_id)
      FROM ${hkInvite} WHERE ${live}`),
    svc.db.orm.update(hkInvite).set({ revokedAt: now }).where(live).returning({ id: hkInvite.id }),
  ]);
  return rows.length > 0;
}

export interface ValidInvite {
  inviteId: string;
  personId: string;
  personName: string;
  appId: string | null;
  expiresAt: number;
}

/** Read-only lookup for the join page. Never consumes the invite. */
export async function findValidInvite(svc: ServiceContext, token: string): Promise<ValidInvite | null> {
  const tokenHash = await sha256Hex(token);
  const row = await svc.db.orm
    .select({
      inviteId: hkInvite.id,
      personId: hkPerson.id,
      personName: hkPerson.name,
      appId: hkPerson.appId,
      expiresAt: hkInvite.expiresAt,
    })
    .from(hkInvite)
    .innerJoin(hkPerson, eq(hkPerson.id, hkInvite.personId))
    .where(
      and(
        eq(hkInvite.tokenHash, tokenHash),
        isNull(hkInvite.usedAt),
        isNull(hkInvite.revokedAt),
        gt(hkInvite.expiresAt, svc.clock()),
        isNull(hkPerson.disabledAt),
      ),
    )
    .get();
  return row ?? null;
}

/** The person whose invite this token redeemed, whether or not it has expired since; null for any other token. */
export async function findUsedInvitePerson(svc: ServiceContext, token: string): Promise<string | null> {
  const row = await svc.db.orm
    .select({ personId: hkInvite.personId })
    .from(hkInvite)
    .where(and(eq(hkInvite.tokenHash, await sha256Hex(token)), isNotNull(hkInvite.usedAt)))
    .get();
  return row?.personId ?? null;
}

/**
 * Redeems an invite into a new session (claim-then-insert). Null for any invalid, used, revoked or
 * expired invite. `replacesTokenHash` is the hash of the session cookie the request carried.
 */
export async function redeemInvite(
  svc: ServiceContext,
  token: string,
  options: { userAgent: string | null; replacesTokenHash?: string | null },
): Promise<ClaimedSession | null> {
  const tokenHash = await sha256Hex(token);
  return claimThenInsertSession(svc, {
    table: hkInvite,
    where: (now) => sql`${hkInvite.tokenHash} = ${tokenHash} AND ${hkInvite.revokedAt} IS NULL AND ${hkInvite.expiresAt} > ${now}`,
    createdVia: 'invite',
    userAgent: options.userAgent,
    replacesTokenHash: options.replacesTokenHash ?? null,
    auditAction: 'invite.redeem',
  });
}

export type InviteStatus = 'live' | 'used' | 'revoked' | 'expired';

/** A person's invites, newest first, with their status and the device (session) that used each one. */
export async function listInvites(svc: ServiceContext, personId: string) {
  const now = svc.clock();
  const rows = await svc.db.orm
    .select({
      id: hkInvite.id,
      createdAt: hkInvite.createdAt,
      expiresAt: hkInvite.expiresAt,
      usedAt: hkInvite.usedAt,
      revokedAt: hkInvite.revokedAt,
      sessionId: hkInvite.usedBySessionId,
      sessionLabel: hkSession.label,
      sessionUserAgent: hkSession.userAgent,
    })
    .from(hkInvite)
    .leftJoin(hkSession, eq(hkSession.id, hkInvite.usedBySessionId))
    .where(eq(hkInvite.personId, personId))
    .orderBy(desc(hkInvite.createdAt), sql`${hkInvite}.rowid DESC`);
  return rows.map((r) => {
    const status: InviteStatus = r.usedAt !== null ? 'used' : r.revokedAt !== null ? 'revoked' : r.expiresAt <= now ? 'expired' : 'live';
    return { ...r, status };
  });
}
