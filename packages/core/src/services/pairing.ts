import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { newId } from '../crypto';
import { hkPairCode, hkRate, hkSession } from '../schema';
import { auditInsert } from './audit';
import { claimThenInsertSession, type ClaimedSession } from './claim';
import type { ServiceContext } from './context';
import { incrementRate, ipBucket, RATE_WINDOW_MS, readRates, retryAfterSeconds } from './rate';
import type { InstanceKey } from './secret';
import type { ActiveSession } from './sessions';

export const PAIR_CODE_TTL_MS = 10 * 60 * 1000;
export const PAIR_CODE_LENGTH = 8;
export const PAIR_CREATE_LIMIT = 3;
export const PAIR_IP_FAILURE_LIMIT = 10;
export const PAIR_GLOBAL_FAILURE_LIMIT = 50;
export const PAIR_GLOBAL_KEY = 'pair:global';

const MAX_COLLISION_RETRIES = 5;
// Largest multiple of 10^8 below 2^32, for rejection sampling without modulo bias.
const UNIFORM_LIMIT = 4_200_000_000;

export type CreatePairCodeResult =
  | { ok: true; id: string; code: string; expiresAt: number }
  | { ok: false; retryAfter: number };

export type RedeemPairCodeResult =
  | { status: 'ok'; claimed: ClaimedSession }
  | { status: 'invalid' }
  | { status: 'rate_limited'; retryAfter: number };

export function randomPairCode(svc: ServiceContext): string {
  for (;;) {
    const bytes = svc.random(4);
    const n = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
    if (n < UNIFORM_LIMIT) return String(n % 10 ** PAIR_CODE_LENGTH).padStart(PAIR_CODE_LENGTH, '0');
  }
}

/** Accepts `1234 5678`, `1234-5678` and similar; null unless exactly eight digits remain. */
export function normalizePairCode(input: string): string | null {
  const digits = input.replace(/[\s-]/g, '');
  return /^[0-9]{8}$/.test(digits) ? digits : null;
}

async function codeHash(key: InstanceKey, code: string): Promise<string> {
  return key.hmacHex(`pair:${code}`);
}

/**
 * Creates a pairing code for the person of `session`: at most 3 per session per hour, a new code
 * voids the session's previous live one, and a code whose hash equals another live code is
 * regenerated. Only the HMAC of the code is stored.
 */
export async function createPairCode(
  svc: ServiceContext,
  key: InstanceKey,
  session: ActiveSession,
): Promise<CreatePairCodeResult> {
  const now = svc.clock();
  const recent = await svc.db.orm
    .select({ createdAt: hkPairCode.createdAt })
    .from(hkPairCode)
    .where(and(eq(hkPairCode.issuedBySessionId, session.id), gt(hkPairCode.createdAt, now - RATE_WINDOW_MS)))
    .orderBy(asc(hkPairCode.createdAt));
  if (recent.length >= PAIR_CREATE_LIMIT) {
    return { ok: false, retryAfter: retryAfterSeconds(svc, recent[recent.length - PAIR_CREATE_LIMIT]!.createdAt) };
  }

  let code = '';
  let hash = '';
  for (let attempt = 0; ; attempt++) {
    if (attempt === MAX_COLLISION_RETRIES) throw new Error('housekey: could not generate a unique pairing code');
    code = randomPairCode(svc);
    hash = await codeHash(key, code);
    const live = await svc.db.orm
      .select({ id: hkPairCode.id })
      .from(hkPairCode)
      .where(and(eq(hkPairCode.codeHash, hash), isNull(hkPairCode.usedAt), gt(hkPairCode.expiresAt, now)))
      .get();
    if (!live) break;
  }

  const row = {
    id: newId(svc.random),
    personId: session.personId,
    issuedBySessionId: session.id,
    codeHash: hash,
    createdAt: now,
    expiresAt: now + PAIR_CODE_TTL_MS,
  };
  await svc.db.batch([
    svc.db.orm
      .update(hkPairCode)
      .set({ expiresAt: now })
      .where(and(eq(hkPairCode.issuedBySessionId, session.id), isNull(hkPairCode.usedAt), gt(hkPairCode.expiresAt, now))),
    svc.db.orm.insert(hkPairCode).values(row),
    auditInsert(svc, {
      actorPersonId: session.personId,
      action: 'pair.create',
      target: row.id,
      detail: { sessionId: session.id, label: session.label, userAgent: session.userAgent },
    }),
  ]);
  return { ok: true, id: row.id, code, expiresAt: row.expiresAt };
}

export interface RedeemPairCodeInput {
  code: string;
  clientIp: string | null;
  userAgent: string | null;
  replacesTokenHash?: string | null;
}

/**
 * Redeems a pairing code into a new session (claim-then-insert). Brute force: the limiter reads
 * first and writes only while under a limit, so an attacker over the limit costs no writes. Per IP
 * bucket 10 failures an hour → 429. Globally, from the 50th failure in an hour every live code is
 * voided (the guess space becomes empty) instead of pausing pairing for everyone.
 *
 * A code only works while the session that created it is live (not revoked or expired), so
 * signing out or revoking a lost device also cancels any code it issued.
 */
export async function redeemPairCode(svc: ServiceContext, key: InstanceKey, input: RedeemPairCodeInput): Promise<RedeemPairCodeResult> {
  const ipKey = `pair:ip:${(await key.hmacHex(`ip:${ipBucket(input.clientIp)}`)).slice(0, 32)}`;
  const rates = await readRates(svc, [ipKey, PAIR_GLOBAL_KEY]);
  const ip = rates.get(ipKey);
  if (ip && ip.count >= PAIR_IP_FAILURE_LIMIT) return { status: 'rate_limited', retryAfter: retryAfterSeconds(svc, ip.windowStart) };

  const code = normalizePairCode(input.code);
  if (code) {
    const hash = await codeHash(key, code);
    const claimed = await claimThenInsertSession(svc, {
      table: hkPairCode,
      where: (now) => sql`${hkPairCode.codeHash} = ${hash} AND ${hkPairCode.expiresAt} > ${now}
        AND EXISTS (SELECT 1 FROM ${hkSession} s WHERE s.id = ${hkPairCode.issuedBySessionId} AND s.revoked_at IS NULL AND s.expires_at > ${now})`,
      createdVia: 'pair',
      userAgent: input.userAgent,
      replacesTokenHash: input.replacesTokenHash ?? null,
      auditAction: 'pair.redeem',
    });
    if (claimed) return { status: 'ok', claimed };
  }

  const now = svc.clock();
  const globalCount = rates.get(PAIR_GLOBAL_KEY)?.count ?? 0;
  const overGlobal = sql`(SELECT count FROM ${hkRate} WHERE key = ${PAIR_GLOBAL_KEY} AND window_start > ${now - RATE_WINDOW_MS}) >= ${PAIR_GLOBAL_FAILURE_LIMIT}`;
  await svc.db.batch([
    incrementRate(svc, ipKey),
    ...(globalCount < PAIR_GLOBAL_FAILURE_LIMIT ? [incrementRate(svc, PAIR_GLOBAL_KEY)] : []),
    // Matches no rows (and writes nothing) unless the global threshold is reached and codes are live.
    svc.db.orm.run(sql`UPDATE ${hkPairCode} SET expires_at = ${now}
      WHERE used_at IS NULL AND expires_at > ${now} AND ${overGlobal}`),
  ]);
  return { status: 'invalid' };
}
