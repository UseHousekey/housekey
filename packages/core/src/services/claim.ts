import { sql, type SQL } from 'drizzle-orm';
import { newId, newToken, sha256Hex } from '../crypto.js';
import { hkAudit, hkInvite, hkPairCode, hkPerson, hkPushSubscription, hkSession } from '../schema.js';
import { DAY_MS, type ServiceContext } from './context.js';

export const SESSION_LIFETIME_MS = 400 * DAY_MS;

export type ClaimTable = typeof hkInvite | typeof hkPairCode;

export interface ClaimOptions {
  table: ClaimTable;
  /** Conditions identifying a live claimable row (secret matches, not revoked/expired). `used_at IS NULL` is added. */
  where: (now: number) => SQL;
  createdVia: 'invite' | 'pair';
  userAgent: string | null;
  auditAction: string;
  /**
   * SHA-256 of the session token the request's cookie carried. That session is revoked in the same
   * batch once the new session exists, because the new cookie overwrites it on this device.
   */
  replacesTokenHash?: string | null;
}

export interface ClaimedSession {
  sessionId: string;
  personId: string;
  /** Plaintext session token for the cookie; only its hash is stored. */
  token: string;
  /** The session the request's cookie belonged to, if it was revoked by this claim. */
  replacedSessionId: string | null;
}

/**
 * Single-use redemption (claim-then-insert). A D1 batch is one transaction, but a 0-row UPDATE does
 * not abort it and later statements can't read an earlier RETURNING. So the new session id is
 * generated here, the claim UPDATE stamps it on exactly one live row of an enabled person, and the
 * session INSERT selects only the row carrying that id. Success iff the INSERT returned a row.
 * Concurrent redemptions of the same secret therefore create exactly one session, and two live rows
 * sharing a secret (pair codes are not unique) still yield at most one session.
 */
export async function claimThenInsertSession(svc: ServiceContext, options: ClaimOptions): Promise<ClaimedSession | null> {
  const { table } = options;
  const now = svc.clock();
  const sessionId = newId(svc.random);
  const token = newToken(svc.random);
  const tokenHash = await sha256Hex(token);
  const userAgent = options.userAgent ? options.userAgent.slice(0, 256) : null;
  const replaces = options.replacesTokenHash ?? null;
  const newSessionExists = sql`EXISTS (SELECT 1 FROM ${hkSession} WHERE ${hkSession.id} = ${sessionId})`;

  const claim = sql`UPDATE ${table} SET used_at = ${now}, used_by_session_id = ${sessionId}
    WHERE id = (
      SELECT ${table.id} FROM ${table} JOIN ${hkPerson} ON ${hkPerson.id} = ${table.personId}
      WHERE ${options.where(now)} AND ${table.usedAt} IS NULL AND ${hkPerson.disabledAt} IS NULL
      ORDER BY ${table.createdAt} LIMIT 1
    )`;

  const insert = sql`INSERT INTO ${hkSession}
      (id, person_id, token_hash, created_at, last_seen_at, expires_at, created_via, user_agent)
    SELECT ${sessionId}, ${table.personId}, ${tokenHash}, ${now}, ${now}, ${now + SESSION_LIFETIME_MS}, ${options.createdVia}, ${userAgent}
    FROM ${table} JOIN ${hkPerson} ON ${hkPerson.id} = ${table.personId}
    WHERE ${table.usedBySessionId} = ${sessionId} AND ${hkPerson.disabledAt} IS NULL
    RETURNING id, person_id`;

  const revokeReplaced = sql`UPDATE ${hkSession} SET revoked_at = ${now}
    WHERE token_hash = ${replaces} AND revoked_at IS NULL AND ${newSessionExists}
    RETURNING id AS replaced_id`;

  const unsubscribeReplaced = sql`DELETE FROM ${hkPushSubscription}
    WHERE session_id IN (SELECT ${hkSession.id} FROM ${hkSession} WHERE ${hkSession.tokenHash} = ${replaces} AND ${hkSession.revokedAt} = ${now})`;

  const replacedId = sql`(SELECT ${hkSession.id} FROM ${hkSession} WHERE ${hkSession.tokenHash} = ${replaces} AND ${hkSession.revokedAt} = ${now})`;
  const audit = sql`INSERT INTO ${hkAudit} (id, at, actor_person_id, action, target, detail)
    SELECT ${newId(svc.random)}, ${now}, ${table.personId}, ${options.auditAction}, ${table.id},
      CASE WHEN ${replacedId} IS NULL THEN json_object('sessionId', ${sessionId})
        ELSE json_object('sessionId', ${sessionId}, 'replacedSessionId', ${replacedId}) END
    FROM ${table}
    WHERE ${table.usedBySessionId} = ${sessionId} AND ${newSessionExists}`;

  const results = await svc.db.batch([
    svc.db.orm.run(claim),
    svc.db.orm.all<{ id: string; person_id: string }>(insert),
    svc.db.orm.all<{ replaced_id: string }>(revokeReplaced),
    svc.db.orm.run(audit),
    svc.db.orm.run(unsubscribeReplaced),
  ]);
  const row = (results[1] as { id: string; person_id: string }[])[0];
  if (!row) return null;
  const replaced = (results[2] as { replaced_id: string }[])[0];
  return { sessionId: row.id, personId: row.person_id, token, replacedSessionId: replaced?.replaced_id ?? null };
}
