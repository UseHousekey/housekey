import { sql, type SQL } from 'drizzle-orm';
import { newId, newToken, sha256Hex } from '../crypto';
import { hkAudit, hkInvite, hkPairCode, hkPerson, hkSession } from '../schema';
import { DAY_MS, type ServiceContext } from './context';

export const SESSION_LIFETIME_MS = 400 * DAY_MS;

export type ClaimTable = typeof hkInvite | typeof hkPairCode;

export interface ClaimOptions {
  table: ClaimTable;
  /** Conditions identifying a live claimable row (secret matches, not revoked/expired). `used_at IS NULL` is added. */
  where: (now: number) => SQL;
  createdVia: 'invite' | 'pair';
  userAgent: string | null;
  auditAction: string;
}

export interface ClaimedSession {
  sessionId: string;
  personId: string;
  /** Plaintext session token for the cookie; only its hash is stored. */
  token: string;
}

/**
 * Single-use redemption (claim-then-insert). A D1 batch is one transaction, but a 0-row UPDATE does
 * not abort it and later statements can't read an earlier RETURNING. So the new session id is
 * generated here, the claim UPDATE stamps it on the row, and the session INSERT selects only the
 * row carrying that id (and a person that is not disabled). Success iff the INSERT returned a row.
 * Concurrent redemptions of the same secret therefore create exactly one session.
 */
export async function claimThenInsertSession(svc: ServiceContext, options: ClaimOptions): Promise<ClaimedSession | null> {
  const { table } = options;
  const now = svc.clock();
  const sessionId = newId(svc.random);
  const token = newToken(svc.random);
  const tokenHash = await sha256Hex(token);
  const userAgent = options.userAgent ? options.userAgent.slice(0, 256) : null;
  const detail = JSON.stringify({ sessionId });

  const claim = sql`UPDATE ${table} SET used_at = ${now}, used_by_session_id = ${sessionId}
    WHERE ${options.where(now)} AND ${table.usedAt} IS NULL`;

  const insert = sql`INSERT INTO ${hkSession}
      (id, person_id, token_hash, created_at, last_seen_at, expires_at, created_via, user_agent)
    SELECT ${sessionId}, ${table.personId}, ${tokenHash}, ${now}, ${now}, ${now + SESSION_LIFETIME_MS}, ${options.createdVia}, ${userAgent}
    FROM ${table} JOIN ${hkPerson} ON ${hkPerson.id} = ${table.personId}
    WHERE ${table.usedBySessionId} = ${sessionId} AND ${hkPerson.disabledAt} IS NULL
    RETURNING id, person_id`;

  const audit = sql`INSERT INTO ${hkAudit} (id, at, actor_person_id, action, target, detail)
    SELECT ${newId(svc.random)}, ${now}, ${table.personId}, ${options.auditAction}, ${table.id}, ${detail}
    FROM ${table}
    WHERE ${table.usedBySessionId} = ${sessionId}
      AND EXISTS (SELECT 1 FROM ${hkSession} WHERE ${hkSession.id} = ${sessionId})`;

  const [, inserted] = await svc.db.batch([
    svc.db.orm.run(claim),
    svc.db.orm.all<{ id: string; person_id: string }>(insert),
    svc.db.orm.run(audit),
  ]);
  const row = (inserted as { id: string; person_id: string }[])[0];
  if (!row) return null;
  return { sessionId: row.id, personId: row.person_id, token };
}
