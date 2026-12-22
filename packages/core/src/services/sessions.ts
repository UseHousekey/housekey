import { and, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { newId, sha256Hex } from '../crypto.js';
import { hkAudit, hkPerson, hkPersonPermission, hkPersonRole, hkPushSubscription, hkRole, hkSession } from '../schema.js';
import { auditInsertWhere } from './audit.js';
import { SESSION_LIFETIME_MS } from './claim.js';
import { DAY_MS, type ServiceContext } from './context.js';
import { parseSettings } from './people.js';
import { effectivePermissions, parsePermissionList } from './permissions.js';

export const RENEW_AFTER_MS = DAY_MS;

export interface ActiveSession {
  id: string;
  personId: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  createdVia: 'invite' | 'pair' | 'setup' | 'passkey';
  label: string | null;
  userAgent: string | null;
  viewAsPersonId: string | null;
  stepupTokenHash: string | null;
  /** Time of the passkey assertion that started the current step-up. */
  stepupStartedAt: number | null;
  stepupUntil: number | null;
}

export type SessionLookup =
  | { status: 'none' }
  | { status: 'revoked' }
  | { status: 'active'; session: ActiveSession; person: SessionPerson; permissions: string[] };

export interface SessionPerson {
  id: string;
  name: string;
  appId: string | null;
  settings: Record<string, unknown>;
}

/**
 * Resolves a session token with one batch keyed by the token hash: session + person, role
 * permissions and overrides. Revoked or expired sessions and disabled people resolve to `revoked`.
 */
export async function lookupSession(svc: ServiceContext, token: string): Promise<SessionLookup> {
  const tokenHash = await sha256Hex(token);
  const { orm } = svc.db;
  const [sessions, roles, overrides] = await svc.db.batch([
    orm
      // D1 returns batch rows as objects keyed by column name, so the selected columns must not
      // collide (hk_person.id and created_at are left out; person_id is the same value).
      .select({
        id: hkSession.id,
        personId: hkSession.personId,
        createdAt: hkSession.createdAt,
        lastSeenAt: hkSession.lastSeenAt,
        expiresAt: hkSession.expiresAt,
        revokedAt: hkSession.revokedAt,
        createdVia: hkSession.createdVia,
        label: hkSession.label,
        userAgent: hkSession.userAgent,
        viewAsPersonId: hkSession.viewAsPersonId,
        stepupTokenHash: hkSession.stepupTokenHash,
        stepupStartedAt: hkSession.stepupStartedAt,
        stepupUntil: hkSession.stepupUntil,
        name: hkPerson.name,
        appId: hkPerson.appId,
        settings: hkPerson.settings,
        disabledAt: hkPerson.disabledAt,
      })
      .from(hkSession)
      .innerJoin(hkPerson, eq(hkPerson.id, hkSession.personId))
      .where(eq(hkSession.tokenHash, tokenHash)),
    orm
      .select({ permissions: hkRole.permissions })
      .from(hkSession)
      .innerJoin(hkPersonRole, eq(hkPersonRole.personId, hkSession.personId))
      .innerJoin(hkRole, eq(hkRole.id, hkPersonRole.roleId))
      .where(eq(hkSession.tokenHash, tokenHash)),
    orm
      .select({ permission: hkPersonPermission.permission, effect: hkPersonPermission.effect })
      .from(hkSession)
      .innerJoin(hkPersonPermission, eq(hkPersonPermission.personId, hkSession.personId))
      .where(eq(hkSession.tokenHash, tokenHash)),
  ]);
  const row = sessions[0];
  if (!row) return { status: 'none' };
  if (row.revokedAt !== null || row.expiresAt <= svc.clock() || row.disabledAt !== null) {
    return { status: 'revoked' };
  }
  return {
    status: 'active',
    session: {
      id: row.id,
      personId: row.personId,
      createdAt: row.createdAt,
      lastSeenAt: row.lastSeenAt,
      expiresAt: row.expiresAt,
      createdVia: row.createdVia,
      label: row.label,
      userAgent: row.userAgent,
      viewAsPersonId: row.viewAsPersonId,
      stepupTokenHash: row.stepupTokenHash,
      stepupStartedAt: row.stepupStartedAt,
      stepupUntil: row.stepupUntil,
    },
    person: { id: row.personId, name: row.name, appId: row.appId, settings: parseSettings(row.settings) },
    permissions: effectivePermissions(
      roles.map((r) => parsePermissionList(r.permissions)),
      overrides,
    ),
  };
}

/**
 * Sliding renewal: at most one write per session per day. Returns true when the session was
 * renewed, in which case the caller re-sends the cookie.
 */
export async function renewSessionIfDue(svc: ServiceContext, session: ActiveSession): Promise<boolean> {
  const now = svc.clock();
  if (now - session.lastSeenAt < RENEW_AFTER_MS) return false;
  const rows = await svc.db.orm
    .update(hkSession)
    .set({ lastSeenAt: now, expiresAt: now + SESSION_LIFETIME_MS })
    .where(and(eq(hkSession.id, session.id), eq(hkSession.lastSeenAt, session.lastSeenAt), isNull(hkSession.revokedAt)))
    .returning({ id: hkSession.id });
  return rows.length > 0;
}

export async function revokeSession(
  svc: ServiceContext,
  sessionId: string,
  options: { actorPersonId?: string | null; audit?: boolean } = {},
): Promise<boolean> {
  const live = and(eq(hkSession.id, sessionId), isNull(hkSession.revokedAt));
  const update = svc.db.orm.update(hkSession).set({ revokedAt: svc.clock() }).where(live).returning({ id: hkSession.id });
  const unsubscribe = svc.db.orm.delete(hkPushSubscription).where(eq(hkPushSubscription.sessionId, sessionId));
  if (!options.audit) {
    const [rows] = await svc.db.batch([update, unsubscribe]);
    return rows.length > 0;
  }
  const [, rows] = await svc.db.batch([
    auditInsertWhere(
      svc,
      { actorPersonId: options.actorPersonId ?? null, action: 'session.revoke', target: sessionId },
      sql`EXISTS (SELECT 1 FROM ${hkSession} WHERE ${live})`,
    ),
    update,
    unsubscribe,
  ]);
  return rows.length > 0;
}

/** Revokes every live session of a person, audited once as `session.revoke_all` with the person as target. */
/** Revokes every live session of a person, optionally keeping one (the caller's own device). */
export async function revokeAllSessions(
  svc: ServiceContext,
  personId: string,
  actorPersonId: string | null = null,
  exceptSessionId: string | null = null,
): Promise<number> {
  const live = and(
    eq(hkSession.personId, personId),
    isNull(hkSession.revokedAt),
    exceptSessionId === null ? undefined : ne(hkSession.id, exceptSessionId),
  );
  const [, rows] = await svc.db.batch([
    auditInsertWhere(svc, { actorPersonId, action: 'session.revoke_all', target: personId }, sql`EXISTS (SELECT 1 FROM ${hkSession} WHERE ${live})`),
    svc.db.orm.update(hkSession).set({ revokedAt: svc.clock() }).where(live).returning({ id: hkSession.id }),
    svc.db.orm
      .delete(hkPushSubscription)
      .where(and(eq(hkPushSubscription.personId, personId), exceptSessionId === null ? undefined : ne(hkPushSubscription.sessionId, exceptSessionId))),
  ]);
  return rows.length;
}

export async function setSessionLabel(
  svc: ServiceContext,
  sessionId: string,
  label: string | null,
  actorPersonId: string | null = null,
): Promise<boolean> {
  const value = label === null ? null : label.trim().slice(0, 100) || null;
  const [, rows] = await svc.db.batch([
    // The owner's id ties the label to them after housekeeping removed the session, so deleting them can still take it out.
    svc.db.orm.run(sql`INSERT INTO ${hkAudit} (id, at, actor_person_id, action, target, detail)
      SELECT ${newId(svc.random)}, ${svc.clock()}, ${actorPersonId}, 'session.label', ${sessionId}, json_object('label', ${value}, 'personId', person_id)
      FROM ${hkSession} WHERE id = ${sessionId}`),
    svc.db.orm.update(hkSession).set({ label: value }).where(eq(hkSession.id, sessionId)).returning({ id: hkSession.id }),
  ]);
  return rows.length > 0;
}

const sessionListColumns = {
  id: hkSession.id,
  personId: hkSession.personId,
  createdAt: hkSession.createdAt,
  lastSeenAt: hkSession.lastSeenAt,
  expiresAt: hkSession.expiresAt,
  revokedAt: hkSession.revokedAt,
  createdVia: hkSession.createdVia,
  userAgent: hkSession.userAgent,
  label: hkSession.label,
  notifications: sql<number>`EXISTS (SELECT 1 FROM ${hkPushSubscription} WHERE ${hkPushSubscription.sessionId} = ${hkSession.id})`,
};

/** `notifications`: whether the device receives notifications (has a push subscription). */
function withNotifications<T extends { notifications: number }>(rows: T[]): (Omit<T, 'notifications'> & { notifications: boolean })[] {
  return rows.map((row) => ({ ...row, notifications: Boolean(row.notifications) }));
}

export async function listSessions(svc: ServiceContext, personId: string) {
  return withNotifications(await svc.db.orm.select(sessionListColumns).from(hkSession).where(eq(hkSession.personId, personId)).orderBy(desc(hkSession.lastSeenAt)));
}

/** Every live (not revoked, not expired) session, newest activity first, with the person's name. */
export async function listActiveSessions(svc: ServiceContext) {
  const rows = await svc.db.orm
    .select({ ...sessionListColumns, personName: hkPerson.name })
    .from(hkSession)
    .innerJoin(hkPerson, eq(hkPerson.id, hkSession.personId))
    .where(and(isNull(hkSession.revokedAt), gt(hkSession.expiresAt, svc.clock()), isNull(hkPerson.disabledAt)))
    .orderBy(desc(hkSession.lastSeenAt));
  return withNotifications(rows);
}
