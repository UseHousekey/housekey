import { and, eq, isNull, lte, sql } from 'drizzle-orm';
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/server';
import { constantTimeEqual, newToken, sha256Hex } from '../crypto.js';
import { hkPasskey, hkSession } from '../schema.js';
import { ADMIN_PERMISSION } from './admins.js';
import { auditInsertWhere, writeAudit } from './audit.js';
import type { ServiceContext } from './context.js';
import { getEffectivePermissions } from './permissions.js';
import type { InstanceKey } from './secret.js';
import type { ActiveSession } from './sessions.js';
import {
  assertionCredentialId,
  authenticationOptions,
  consumeChallenge,
  listPasskeys,
  storeChallenge,
  verifyAssertion,
  type RelyingParty,
} from './webauthn.js';

/** Idle window of a step-up; admin API use extends it. */
export const STEPUP_WINDOW_MS = 15 * 60 * 1000;
/** A step-up never lasts longer than this after the passkey assertion. */
export const STEPUP_CAP_MS = 12 * 60 * 60 * 1000;
/** The sliding extension writes at most once per this interval. */
export const STEPUP_EXTEND_EVERY_MS = 60 * 1000;
/** Adding a passkey needs an assertion at most this old. */
export const FRESH_ASSERTION_MS = 5 * 60 * 1000;

export const STEPUP_HEADER = 'X-HK-Stepup';
/** Header carrying the admin page nonce; every admin action requires it. */
export const ADMIN_PAGE_HEADER = 'X-HK-Admin-Page';

/**
 * Per-session value the server writes into the admin page and nowhere else. Admin actions require
 * it, so a script running in an app page (which can't load or read the admin page) can't act as the
 * admin with the cookie, nor with a step-up token it found in storage.
 */
export async function adminPageNonce(key: InstanceKey, sessionId: string): Promise<string> {
  return (await key.hmacHex(`admin-page:${sessionId}`)).slice(0, 43);
}

/** Whether a request's admin page header carries the nonce of its own session. */
export async function fromAdminPage(header: string | undefined, key: InstanceKey, sessionId: string): Promise<boolean> {
  return constantTimeEqual(header ?? '', await adminPageNonce(key, sessionId));
}

export function isStepUpLive(session: Pick<ActiveSession, 'stepupUntil' | 'stepupStartedAt'>, now: number): boolean {
  return (
    session.stepupUntil !== null &&
    session.stepupStartedAt !== null &&
    session.stepupUntil > now &&
    session.stepupStartedAt + STEPUP_CAP_MS > now
  );
}

export async function beginStepUp(
  svc: ServiceContext,
  rp: RelyingParty,
  session: ActiveSession,
): Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON } | null> {
  const passkeys = await listPasskeys(svc, session.personId);
  if (passkeys.length === 0) return null;
  const options = await authenticationOptions(svc, rp, passkeys);
  const challengeId = await storeChallenge(svc, { sessionId: session.id, purpose: 'stepup', challenge: options.challenge });
  return { challengeId, options };
}

export type StepUpResult = { ok: true; token: string; until: number } | { ok: false };

/**
 * Verifies a step-up assertion. The passkey must belong to the session's person, who must still
 * have `admin`. On success the session gets a new step-up token (only its hash is stored), any
 * view-as ends, the signature counter is updated and the step-up is audited.
 */
export async function finishStepUp(
  svc: ServiceContext,
  rp: RelyingParty,
  session: ActiveSession,
  input: { challengeId: unknown; response: unknown },
): Promise<StepUpResult> {
  const fail = async (reason: string): Promise<StepUpResult> => {
    await writeAudit(svc, { actorPersonId: session.personId, action: 'stepup.failure', target: session.id, detail: { reason } });
    return { ok: false };
  };
  const challenge = await consumeChallenge(svc, { id: input.challengeId, sessionId: session.id, purpose: 'stepup' });
  if (!challenge) return fail('challenge');
  const credentialId = assertionCredentialId(input.response);
  const passkey = credentialId ? (await listPasskeys(svc, session.personId)).find((p) => p.id === credentialId) : undefined;
  if (!passkey) return fail('passkey');
  const counter = await verifyAssertion(rp, input.response, challenge, passkey);
  if (counter === null) return fail('assertion');
  if (!(await getEffectivePermissions(svc, session.personId)).includes(ADMIN_PERMISSION)) return fail('permission');

  const now = svc.clock();
  const token = newToken(svc.random);
  const until = now + STEPUP_WINDOW_MS;
  const live = and(eq(hkSession.id, session.id), isNull(hkSession.revokedAt));
  const sessionLive = sql`EXISTS (SELECT 1 FROM ${hkSession} WHERE ${live})`;
  const [, , updated] = await svc.db.batch([
    svc.db.orm.update(hkPasskey).set({ counter: sql`MAX(${hkPasskey.counter}, ${counter})`, lastUsedAt: now }).where(and(eq(hkPasskey.id, passkey.id), sessionLive)),
    auditInsertWhere(svc, { actorPersonId: session.personId, action: 'stepup.success', target: session.id, detail: { passkeyId: passkey.id } }, sessionLive),
    svc.db.orm
      .update(hkSession)
      .set({ stepupTokenHash: await sha256Hex(token), stepupStartedAt: now, stepupUntil: until, viewAsPersonId: null })
      .where(live)
      .returning({ id: hkSession.id }),
  ]);
  if (updated.length === 0) return { ok: false };
  return { ok: true, token, until };
}

/**
 * Checks the `X-HK-Stepup` token against the session and slides the window. The extension is
 * written at most once a minute and never past 12 hours after the assertion.
 */
export async function checkStepUp(svc: ServiceContext, session: ActiveSession, token: string | null | undefined): Promise<boolean> {
  const now = svc.clock();
  if (!token || token.length > 128 || !session.stepupTokenHash || !isStepUpLive(session, now)) return false;
  if ((await sha256Hex(token)) !== session.stepupTokenHash) return false;
  const lastExtendedAt = session.stepupUntil! - STEPUP_WINDOW_MS;
  const until = Math.min(now + STEPUP_WINDOW_MS, session.stepupStartedAt! + STEPUP_CAP_MS);
  if (now - lastExtendedAt >= STEPUP_EXTEND_EVERY_MS && until > session.stepupUntil!) {
    await svc.db.orm
      .update(hkSession)
      .set({ stepupUntil: until })
      .where(and(eq(hkSession.id, session.id), lte(hkSession.stepupUntil, until), eq(hkSession.stepupTokenHash, session.stepupTokenHash)));
    session.stepupUntil = until;
  }
  return true;
}

/** Whether the current step-up came from an assertion recent enough to add a passkey. */
export function hasFreshAssertion(session: ActiveSession, now: number): boolean {
  return session.stepupStartedAt !== null && now - session.stepupStartedAt <= FRESH_ASSERTION_MS;
}
