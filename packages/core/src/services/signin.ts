import { eq, sql } from 'drizzle-orm';
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/server';
import { base64url, constantTimeEqual, newId, newToken, sha256Hex } from '../crypto.js';
import { hkAudit, hkChallenge, hkPasskey, hkPerson, hkPushSubscription, hkSession, hkSetup } from '../schema.js';
import { adminHolders } from './admins.js';
import { SESSION_LIFETIME_MS } from './claim.js';
import type { ServiceContext } from './context.js';
import type { InstanceKey } from './secret.js';
import { readSetupCompleted } from './setup.js';
import { assertionCredentialId, authenticationOptions, CHALLENGE_TTL_MS, listPasskeys, verifyAssertion, type RelyingParty, type StoredPasskey } from './webauthn.js';

const MAX_CHALLENGE_LENGTH = 256;

function challengeMac(key: InstanceKey, rp: RelyingParty, nonce: string, expiry: number): Promise<string> {
  return key.hmacHex(`signin-challenge:${rp.id}:${nonce}:${expiry}`);
}

function fromBase64urlText(value: string): string | null {
  try {
    return atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    return null;
  }
}

/**
 * Starts a passkey sign-in. The challenge carries its own proof (`nonce.expiry.mac`, keyed with the
 * instance secret and bound to the host name), so this writes nothing: anyone may ask for one as
 * often as they like without costing the database anything. The options name no passkey (the
 * authenticator offers its own discoverable ones), so they are the same for every visitor apart from
 * the challenge.
 */
export async function beginPasskeySignIn(
  svc: ServiceContext,
  key: InstanceKey,
  rp: RelyingParty,
): Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }> {
  const nonce = base64url(svc.random(16));
  const expiry = svc.clock() + CHALLENGE_TTL_MS;
  const raw = `${nonce}.${expiry}.${await challengeMac(key, rp, nonce, expiry)}`;
  const options = await authenticationOptions(svc, rp, null, new TextEncoder().encode(raw));
  return { challengeId: options.challenge, options };
}

/** The nonce of a challenge this instance issued for this host name and that has not expired, else null. */
async function checkChallenge(svc: ServiceContext, key: InstanceKey, rp: RelyingParty, challengeId: unknown): Promise<{ nonce: string; expiry: number } | null> {
  if (typeof challengeId !== 'string' || challengeId.length > MAX_CHALLENGE_LENGTH || !/^[A-Za-z0-9_-]+$/.test(challengeId)) return null;
  const parts = fromBase64urlText(challengeId)?.split('.');
  if (!parts || parts.length !== 3 || !/^[A-Za-z0-9_-]{22}$/.test(parts[0]!) || !/^[0-9]{1,15}$/.test(parts[1]!)) return null;
  const [nonce, expiryText, mac] = parts as [string, string, string];
  const expiry = Number(expiryText);
  if (!constantTimeEqual(mac, await challengeMac(key, rp, nonce, expiry))) return null;
  if (expiry <= svc.clock()) return null;
  // Answered before the assertion is checked, so a replay reads as used rather than as a bad passkey.
  const used = await svc.db.orm.select({ id: hkChallenge.id }).from(hkChallenge).where(eq(hkChallenge.id, nonce)).get();
  return used ? null : { nonce, expiry };
}

export interface FinishSignInInput {
  challengeId: unknown;
  response: unknown;
  userAgent: string | null;
  /** SHA-256 of the session token the request's cookie carried; that session ends when the new one starts. */
  replacesTokenHash: string | null;
}

export type SignInResult =
  | { status: 'ok'; personId: string; sessionId: string; token: string; replacedSessionId: string | null }
  /** The challenge is not this instance's, is for another host name, has expired or was used already. */
  | { status: 'expired' }
  /** Every other refusal, deliberately alike so the answer tells nothing about people or passkeys. */
  | { status: 'refused' };

/** The user handle an assertion carries, if any; setup registers passkeys with the person id as user handle. */
function userHandle(response: unknown): unknown {
  return (response as { response?: { userHandle?: unknown } } | null)?.response?.userHandle;
}

/**
 * Finishes a passkey sign-in. Only a passkey of the person who holds `admin` now (enabled, so not
 * disabled) is accepted, with user verification, and only while setup is complete: recovery reopens
 * setup and deletes the old passkeys. A refusal writes nothing. On success one batch first records
 * the challenge as used (its nonce as an `hk_challenge` row, so a replay or a concurrent duplicate
 * claims nothing), then creates the session, updates the signature counter, ends the session the
 * device had and audits `passkey.signin`. Every statement re-checks the claim, and the session insert
 * also that the passkey, the enabled person and the finished setup are still there. The new session
 * has no step-up: the admin section asks for its own confirmation, as on any device.
 */
export async function finishPasskeySignIn(
  svc: ServiceContext,
  key: InstanceKey,
  rp: RelyingParty,
  input: FinishSignInInput,
): Promise<SignInResult> {
  const refused = { status: 'refused' } as const;
  const challenge = await checkChallenge(svc, key, rp, input.challengeId);
  if (!challenge) return { status: 'expired' };
  if (!(await readSetupCompleted(svc))) return refused;
  const credentialId = assertionCredentialId(input.response);
  if (!credentialId) return refused;
  let passkey: StoredPasskey | undefined;
  for (const personId of await adminHolders(svc)) {
    passkey = (await listPasskeys(svc, personId)).find((p) => p.id === credentialId);
    if (passkey) break;
  }
  if (!passkey) return refused;
  const handle = userHandle(input.response);
  if (handle !== undefined && handle !== null && handle !== '' && handle !== base64url(new TextEncoder().encode(passkey.personId))) return refused;
  const counter = await verifyAssertion(rp, input.response, input.challengeId as string, passkey);
  if (counter === null) return refused;

  const { orm } = svc.db;
  const now = svc.clock();
  const personId = passkey.personId;
  const sessionId = newId(svc.random);
  const token = newToken(svc.random);
  const userAgent = input.userAgent ? input.userAgent.slice(0, 256) : null;
  const replaces = input.replacesTokenHash;
  const claimed = sql`EXISTS (SELECT 1 FROM ${hkChallenge} WHERE ${hkChallenge.id} = ${challenge.nonce} AND ${hkChallenge.sessionId} = ${sessionId})`;
  const allowed = sql`EXISTS (SELECT 1 FROM ${hkPasskey} JOIN ${hkPerson} ON ${hkPerson.id} = ${hkPasskey.personId}
      WHERE ${hkPasskey.id} = ${passkey.id} AND ${hkPasskey.personId} = ${personId} AND ${hkPerson.disabledAt} IS NULL)
    AND EXISTS (SELECT 1 FROM ${hkSetup} WHERE id = 1 AND completed_at IS NOT NULL)`;
  const created = sql`EXISTS (SELECT 1 FROM ${hkSession} WHERE ${hkSession.id} = ${sessionId})`;
  const replacedId = sql`(SELECT ${hkSession.id} FROM ${hkSession} WHERE ${hkSession.tokenHash} = ${replaces} AND ${hkSession.revokedAt} = ${now})`;

  const results = (await svc.db.batch([
    orm.run(sql`INSERT OR IGNORE INTO ${hkChallenge} (id, session_id, purpose, challenge, expires_at)
      VALUES (${challenge.nonce}, ${sessionId}, 'signin', ${input.challengeId as string}, ${challenge.expiry})`),
    orm.all<{ id: string }>(sql`INSERT INTO ${hkSession}
        (id, person_id, token_hash, created_at, last_seen_at, expires_at, created_via, user_agent)
      SELECT ${sessionId}, ${personId}, ${await sha256Hex(token)}, ${now}, ${now}, ${now + SESSION_LIFETIME_MS}, 'passkey', ${userAgent}
      WHERE ${claimed} AND ${allowed}
      RETURNING id`),
    orm.run(sql`UPDATE ${hkPasskey} SET counter = MAX(counter, ${counter}), last_used_at = ${now} WHERE id = ${passkey.id} AND ${created}`),
    orm.all<{ replaced_id: string }>(sql`UPDATE ${hkSession} SET revoked_at = ${now}
      WHERE token_hash = ${replaces} AND id <> ${sessionId} AND revoked_at IS NULL AND ${created}
      RETURNING id AS replaced_id`),
    orm.run(sql`DELETE FROM ${hkPushSubscription}
      WHERE session_id IN (SELECT ${hkSession.id} FROM ${hkSession} WHERE ${hkSession.tokenHash} = ${replaces} AND ${hkSession.revokedAt} = ${now}) AND ${created}`),
    orm.run(sql`INSERT INTO ${hkAudit} (id, at, actor_person_id, action, target, detail)
      SELECT ${newId(svc.random)}, ${now}, ${personId}, 'passkey.signin', ${sessionId},
        CASE WHEN ${replacedId} IS NULL THEN json_object('passkeyId', ${passkey.id})
          ELSE json_object('passkeyId', ${passkey.id}, 'replacedSessionId', ${replacedId}) END
      WHERE ${created}`),
  ] as never)) as unknown[];
  if ((results[1] as { id: string }[]).length === 0) {
    const used = await orm.all<{ id: string }>(sql`SELECT ${hkChallenge.id} AS id FROM ${hkChallenge} WHERE ${hkChallenge.id} = ${challenge.nonce} AND ${hkChallenge.sessionId} <> ${sessionId}`);
    return used.length > 0 ? { status: 'expired' } : refused;
  }
  const replaced = (results[3] as { replaced_id: string }[])[0];
  return { status: 'ok', personId, sessionId, token, replacedSessionId: replaced?.replaced_id ?? null };
}
