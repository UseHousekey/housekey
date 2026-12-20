import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { newId } from '../crypto.js';
import { hkPairCode, hkSession } from '../schema.js';
import { auditInsert } from './audit.js';
import { claimThenInsertSession, type ClaimedSession } from './claim.js';
import type { ServiceContext } from './context.js';
import { claimRate, ipBucket, RATE_WINDOW_MS, releaseRate, retryAfterSeconds } from './rate.js';
import type { InstanceKey } from './secret.js';
import type { ActiveSession } from './sessions.js';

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
 * Redeems a pairing code into a new session (claim-then-insert). Brute force: every attempt first
 * takes a slot (given back when the code is right), in one statement with the limit check, so
 * parallel requests can't exceed a limit and an attacker over it costs no writes. Per IP bucket 10
 * failures an hour → 429. Globally, from the 50th failure in an hour every live code is voided after
 * each failure (the guess space becomes empty) instead of pausing pairing for everyone.
 *
 * A code only works while the session that created it is live (not revoked or expired), so
 * signing out or revoking a lost device also cancels any code it issued.
 */
export async function redeemPairCode(svc: ServiceContext, key: InstanceKey, input: RedeemPairCodeInput): Promise<RedeemPairCodeResult> {
  const ipKey = `pair:ip:${(await key.hmacHex(`ip:${ipBucket(input.clientIp)}`)).slice(0, 32)}`;
  const ipClaim = await claimRate(svc, ipKey, PAIR_IP_FAILURE_LIMIT);
  if (!ipClaim.ok) return { status: 'rate_limited', retryAfter: ipClaim.retryAfter };
  const globalClaim = await claimRate(svc, PAIR_GLOBAL_KEY, PAIR_GLOBAL_FAILURE_LIMIT);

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
    if (claimed) {
      await svc.db.batch([releaseRate(svc, ipKey, ipClaim), ...(globalClaim.ok ? [releaseRate(svc, PAIR_GLOBAL_KEY, globalClaim)] : [])]);
      return { status: 'ok', claimed };
    }
  }

  if (!globalClaim.ok || globalClaim.count >= PAIR_GLOBAL_FAILURE_LIMIT) {
    const now = svc.clock();
    await svc.db.orm.update(hkPairCode).set({ expiresAt: now }).where(and(isNull(hkPairCode.usedAt), gt(hkPairCode.expiresAt, now)));
  }
  return { status: 'invalid' };
}
