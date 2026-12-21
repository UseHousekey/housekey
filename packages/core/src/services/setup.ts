import { eq, sql } from 'drizzle-orm';
import { constantTimeEqual, newId, newToken, sha256Hex } from '../crypto.js';
import { hkAudit, hkInvite, hkPairCode, hkPasskey, hkPerson, hkPersonRole, hkPushSubscription, hkRole, hkSession, hkSetup } from '../schema.js';
import { ADMIN_PERMISSION, adminHolders } from './admins.js';
import { SESSION_LIFETIME_MS } from './claim.js';
import type { ServiceContext } from './context.js';
import { claimRate, ipBucket, readRates, releaseRate } from './rate.js';
import type { InstanceKey } from './secret.js';
import { STEPUP_WINDOW_MS } from './stepup.js';
import { passkeyInsertWhere, type NewPasskey } from './webauthn.js';

export const SETUP_CODE_MIN_LENGTH = 12;
export const SETUP_IP_FAILURE_LIMIT = 10;
export const SETUP_GLOBAL_FAILURE_LIMIT = 100;
export const SETUP_GLOBAL_KEY = 'setup:global';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export async function readSetupCompleted(svc: ServiceContext): Promise<boolean> {
  const row = await svc.db.orm.select({ completedAt: hkSetup.completedAt }).from(hkSetup).where(eq(hkSetup.id, 1)).get();
  return row?.completedAt != null;
}

/**
 * Setup-complete flag for one core instance (one isolate). Only `true` is cached, so reopening
 * setup for recovery (an SQL update) takes effect after the isolate is recycled, while `/setup`
 * itself always reads the database.
 */
export class SetupState {
  #complete = false;

  constructor(private readonly svc: ServiceContext) {}

  async isComplete(): Promise<boolean> {
    if (this.#complete) return true;
    this.#complete = await readSetupCompleted(this.svc);
    return this.#complete;
  }

  markComplete(): void {
    this.#complete = true;
  }
}

/** A configured `SETUP_CODE` counts only when it has at least 12 characters; empty or shorter means unset. */
export function configuredSetupCode(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length >= SETUP_CODE_MIN_LENGTH ? trimmed : null;
}

/** Generated codes are Crockford base32: case, spaces and dashes don't matter, and I/L/O read as 1/1/0. */
export function normalizeGeneratedCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
}

export function formatGeneratedCode(code: string): string {
  return code.match(/.{1,4}/g)?.join('-') ?? code;
}

export interface SetupMode {
  /** Setup was completed before and has been reopened to recover admin access. */
  recovery: boolean;
  /** Where the code comes from: the deployer's `SETUP_CODE` or a generated one in the logs. */
  source: 'configured' | 'generated';
  /** The configured code was retired for good after too many wrong attempts; the generated code applies. */
  configuredRetired: boolean;
}

/** Whether wrong setup codes reached the global limit in the current window. */
export async function setupGlobalLimitReached(svc: ServiceContext): Promise<boolean> {
  const rates = await readRates(svc, [SETUP_GLOBAL_KEY]);
  return (rates.get(SETUP_GLOBAL_KEY)?.count ?? 0) >= SETUP_GLOBAL_FAILURE_LIMIT;
}

/**
 * First setup on an empty database, or recovery of an instance that already has people. The first
 * time wrong codes reach the global limit, a configured code (possibly short and human-chosen) is
 * retired for good and the generated code, which can't realistically be guessed, takes over. A pause
 * per hour would leave a weak code open to about 100 guesses an hour for as long as setup stays open.
 */
export async function setupMode(svc: ServiceContext, configured: string | null, globalLimitReached: boolean): Promise<SetupMode> {
  const [anyone, setup] = await Promise.all([
    svc.db.orm.select({ id: hkPerson.id }).from(hkPerson).limit(1).get(),
    svc.db.orm.select({ retiredAt: hkSetup.configuredRetiredAt }).from(hkSetup).where(eq(hkSetup.id, 1)).get(),
  ]);
  const recovery = anyone !== undefined;
  // Recovery never uses the configured code: more people may know it than the current admin.
  const useConfigured = configured !== null && !recovery;
  let retired = setup?.retiredAt != null;
  if (useConfigured && !retired && globalLimitReached) {
    await svc.db.orm.run(sql`UPDATE ${hkSetup} SET configured_retired_at = ${svc.clock()} WHERE id = 1 AND configured_retired_at IS NULL`);
    retired = true;
  }
  return {
    recovery,
    source: useConfigured && !retired ? 'configured' : 'generated',
    configuredRetired: useConfigured && retired,
  };
}

/**
 * Returns the generated setup code, creating it if there is none. The code is generated inside the
 * database (never bound as a query parameter, so it can't show up in a logged query error) with a
 * conditional update, then read back, so racing isolates end up with the same code.
 */
export async function ensureGeneratedCode(svc: ServiceContext): Promise<string | null> {
  const chars = Array.from({ length: SETUP_CODE_MIN_LENGTH }, () => `substr('${CROCKFORD}', (random() & 31) + 1, 1)`).join(' || ');
  await svc.db.orm.run(
    sql`UPDATE ${hkSetup} SET generated_code = ${sql.raw(chars)} WHERE id = 1 AND generated_code IS NULL AND completed_at IS NULL`,
  );
  const row = await svc.db.orm.select({ code: hkSetup.generatedCode, completedAt: hkSetup.completedAt }).from(hkSetup).where(eq(hkSetup.id, 1)).get();
  return row && row.completedAt === null ? row.code : null;
}

export type SetupCodeCheck =
  | { status: 'ok'; mode: SetupMode; adminId: string | null; adminName: string | null }
  | { status: 'invalid' }
  | { status: 'closed' }
  | { status: 'rate_limited'; retryAfter: number };

/**
 * Checks the setup code a setup call carries. Codes are compared as HMACs in constant time and are
 * never bound into a query. Every attempt first takes a slot (given back when the code is right), so
 * parallel requests can't exceed the limits: 10 an hour per IP bucket → 429. Guesses at a configured
 * code also take a global slot; at 100 in an hour the configured code is retired instead of locking
 * setup, so a burst of wrong guesses can't keep the real deployer out.
 */
export async function checkSetupCode(
  svc: ServiceContext,
  key: InstanceKey,
  input: { code: unknown; configured: string | null; clientIp: string | null },
): Promise<SetupCodeCheck> {
  const ipKey = `setup:ip:${(await key.hmacHex(`ip:${ipBucket(input.clientIp)}`)).slice(0, 32)}`;
  const ipClaim = await claimRate(svc, ipKey, SETUP_IP_FAILURE_LIMIT);
  if (!ipClaim.ok) return { status: 'rate_limited', retryAfter: ipClaim.retryAfter };
  if (await readSetupCompleted(svc)) {
    await releaseRate(svc, ipKey, ipClaim);
    return { status: 'closed' };
  }

  const globalClaim = input.configured ? await claimRate(svc, SETUP_GLOBAL_KEY, SETUP_GLOBAL_FAILURE_LIMIT) : null;
  const mode = await setupMode(svc, input.configured, globalClaim !== null && !globalClaim.ok);
  const expected = mode.source === 'configured' ? input.configured : await ensureGeneratedCode(svc);
  const given = typeof input.code === 'string' && input.code.length <= 256 ? input.code : '';
  const attempt = mode.source === 'configured' ? given.trim() : normalizeGeneratedCode(given);
  let ok = false;
  if (expected && attempt) {
    const [a, b] = await Promise.all([key.hmacHex(`setup:${attempt}`), key.hmacHex(`setup:${expected}`)]);
    ok = constantTimeEqual(a, b);
  }
  if (ok) {
    await svc.db.batch([releaseRate(svc, ipKey, ipClaim), ...(globalClaim?.ok ? [releaseRate(svc, SETUP_GLOBAL_KEY, globalClaim)] : [])]);
    const holders = mode.recovery ? await adminHolders(svc) : [];
    const admin = holders[0] ? await svc.db.orm.select({ id: hkPerson.id, name: hkPerson.name }).from(hkPerson).where(eq(hkPerson.id, holders[0])).get() : undefined;
    return { status: 'ok', mode, adminId: admin?.id ?? null, adminName: admin?.name ?? null };
  }
  return { status: 'invalid' };
}

export interface CompleteSetupInput {
  /** Id for the admin person when none exists yet (the WebAuthn user id used at registration). */
  newPersonId: string;
  /** The existing admin to attach to (recovery), or null to create one. */
  adminId: string | null;
  name: string;
  recovery: boolean;
  passkey: NewPasskey;
  passkeyName: string;
  userAgent: string | null;
  replacesTokenHash: string | null;
}

export interface CompletedSetup {
  personId: string;
  sessionToken: string;
  stepupToken: string;
  stepupUntil: number;
}

/**
 * Completes setup with the claim pattern: one batch first marks setup complete with a unique
 * marker, and every later statement only writes while that marker is present, so of two racing
 * completions exactly one creates the admin. The batch creates (or, in recovery, reuses) the admin
 * person, the `admin` role, the session with a step-up already active and the passkey. Recovery also
 * revokes all of that person's other sessions, unused invites and pairing codes, and deletes their
 * old passkeys.
 */
export async function completeSetup(svc: ServiceContext, input: CompleteSetupInput): Promise<CompletedSetup | null> {
  const { orm } = svc.db;
  const now = svc.clock();
  const marker = `claim:${newId(svc.random)}`;
  const personId = input.adminId ?? input.newPersonId;
  const sessionId = newId(svc.random);
  const sessionToken = newToken(svc.random);
  const stepupToken = newToken(svc.random);
  const stepupUntil = now + STEPUP_WINDOW_MS;
  const userAgent = input.userAgent ? input.userAgent.slice(0, 256) : null;
  const claimed = sql`EXISTS (SELECT 1 FROM ${hkSetup} WHERE id = 1 AND generated_code = ${marker})`;
  const adminRole = sql`(SELECT id FROM ${hkRole} WHERE name = ${ADMIN_PERMISSION})`;

  const statements = [
    orm.run(sql`UPDATE ${hkSetup} SET completed_at = ${now}, generated_code = ${marker} WHERE id = 1 AND completed_at IS NULL`),
    ...(input.adminId
      ? []
      : [
          orm.run(sql`INSERT INTO ${hkPerson} (id, name, app_id, settings, created_at)
            SELECT ${personId}, ${input.name}, NULL, '{}', ${now} WHERE ${claimed}`),
          orm.run(sql`INSERT INTO ${hkRole} (id, name, permissions, created_at)
            SELECT ${newId(svc.random)}, ${ADMIN_PERMISSION}, ${JSON.stringify([ADMIN_PERMISSION])}, ${now}
            WHERE ${claimed} AND NOT EXISTS (SELECT 1 FROM ${hkRole} WHERE name = ${ADMIN_PERMISSION})`),
          orm.run(sql`INSERT INTO ${hkPersonRole} (person_id, role_id) SELECT ${personId}, ${adminRole} WHERE ${claimed}`),
        ]),
    ...(input.recovery
      ? [
          orm.run(sql`DELETE FROM ${hkPushSubscription} WHERE person_id = ${personId} AND ${claimed}`),
          orm.run(sql`UPDATE ${hkSession} SET revoked_at = ${now} WHERE person_id = ${personId} AND revoked_at IS NULL AND ${claimed}`),
          orm.run(sql`DELETE FROM ${hkPasskey} WHERE person_id = ${personId} AND ${claimed}`),
          orm.run(sql`UPDATE ${hkInvite} SET revoked_at = ${now}
            WHERE person_id = ${personId} AND used_at IS NULL AND revoked_at IS NULL AND ${claimed}`),
          orm.run(sql`UPDATE ${hkPairCode} SET expires_at = ${now}
            WHERE person_id = ${personId} AND used_at IS NULL AND expires_at > ${now} AND ${claimed}`),
        ]
      : []),
    orm.run(sql`DELETE FROM ${hkPushSubscription}
      WHERE session_id IN (SELECT id FROM ${hkSession} WHERE token_hash = ${input.replacesTokenHash}) AND ${claimed}`),
    orm.run(sql`UPDATE ${hkSession} SET revoked_at = ${now} WHERE token_hash = ${input.replacesTokenHash} AND revoked_at IS NULL AND ${claimed}`),
    orm.all<{ id: string }>(sql`INSERT INTO ${hkSession}
        (id, person_id, token_hash, created_at, last_seen_at, expires_at, created_via, user_agent, stepup_token_hash, stepup_started_at, stepup_until)
      SELECT ${sessionId}, ${personId}, ${await sha256Hex(sessionToken)}, ${now}, ${now}, ${now + SESSION_LIFETIME_MS}, 'setup', ${userAgent},
        ${await sha256Hex(stepupToken)}, ${now}, ${stepupUntil}
      WHERE ${claimed}
      RETURNING id`),
    passkeyInsertWhere(svc, personId, input.passkey, input.passkeyName, claimed),
    orm.run(sql`INSERT INTO ${hkAudit} (id, at, actor_person_id, action, target, detail)
      SELECT ${newId(svc.random)}, ${now}, ${personId}, ${input.recovery ? 'setup.recovered' : 'setup.completed'}, ${personId},
        ${JSON.stringify({ sessionId, passkeyId: input.passkey.id })}
      WHERE ${claimed}`),
    orm.run(sql`UPDATE ${hkSetup} SET generated_code = NULL WHERE id = 1 AND generated_code = ${marker}`),
  ];
  const results = (await svc.db.batch(statements as never)) as unknown[];
  const created = results.find((r) => Array.isArray(r) && (r as { id?: string }[])[0]?.id === sessionId);
  if (!created) return null;
  return { personId, sessionToken, stepupToken, stepupUntil };
}
