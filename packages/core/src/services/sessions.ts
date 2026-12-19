import { and, eq, isNull } from 'drizzle-orm';
import { sha256Hex } from '../crypto';
import { hkPerson, hkPersonPermission, hkPersonRole, hkRole, hkSession } from '../schema';
import { auditInsert } from './audit';
import { SESSION_LIFETIME_MS } from './claim';
import { DAY_MS, type ServiceContext } from './context';
import { parseSettings } from './people';
import { effectivePermissions, parsePermissionList } from './permissions';

export const RENEW_AFTER_MS = DAY_MS;

export interface ActiveSession {
  id: string;
  personId: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  createdVia: 'invite' | 'pair' | 'setup';
  label: string | null;
  userAgent: string | null;
  viewAsPersonId: string | null;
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
  const update = svc.db.orm
    .update(hkSession)
    .set({ revokedAt: svc.clock() })
    .where(and(eq(hkSession.id, sessionId), isNull(hkSession.revokedAt)))
    .returning({ id: hkSession.id });
  if (!options.audit) return (await update).length > 0;
  const [rows] = await svc.db.batch([
    update,
    auditInsert(svc, { actorPersonId: options.actorPersonId ?? null, action: 'session.revoke', target: sessionId }),
  ]);
  return rows.length > 0;
}

export async function revokeAllSessions(svc: ServiceContext, personId: string, actorPersonId: string | null = null): Promise<number> {
  const [rows] = await svc.db.batch([
    svc.db.orm
      .update(hkSession)
      .set({ revokedAt: svc.clock() })
      .where(and(eq(hkSession.personId, personId), isNull(hkSession.revokedAt)))
      .returning({ id: hkSession.id }),
    auditInsert(svc, { actorPersonId, action: 'session.revoke', target: personId, detail: { all: true } }),
  ]);
  return rows.length;
}

export async function setSessionLabel(svc: ServiceContext, sessionId: string, label: string | null): Promise<boolean> {
  const value = label === null ? null : label.trim().slice(0, 100) || null;
  const rows = await svc.db.orm
    .update(hkSession)
    .set({ label: value })
    .where(eq(hkSession.id, sessionId))
    .returning({ id: hkSession.id });
  return rows.length > 0;
}

export async function listSessions(svc: ServiceContext, personId: string) {
  return svc.db.orm
    .select({
      id: hkSession.id,
      createdAt: hkSession.createdAt,
      lastSeenAt: hkSession.lastSeenAt,
      expiresAt: hkSession.expiresAt,
      revokedAt: hkSession.revokedAt,
      createdVia: hkSession.createdVia,
      userAgent: hkSession.userAgent,
      label: hkSession.label,
    })
    .from(hkSession)
    .where(eq(hkSession.personId, personId));
}
