import { and, eq, sql } from 'drizzle-orm';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/server';
import { hkPasskey } from '../schema.js';
import { auditInsertWhere } from './audit.js';
import type { ServiceContext } from './context.js';
import type { ActiveSession } from './sessions.js';
import {
  consumeChallenge,
  listPasskeys,
  passkeyName,
  registrationOptions,
  storeChallenge,
  verifyRegistration,
  type RelyingParty,
  type StoredPasskey,
} from './webauthn.js';

/** Registration options for another passkey of the session's person; their existing passkeys are excluded. */
export async function beginPasskeyRegistration(
  svc: ServiceContext,
  rp: RelyingParty,
  session: ActiveSession,
  personName: string,
): Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }> {
  const existing = await listPasskeys(svc, session.personId);
  const options = await registrationOptions(svc, rp, { id: session.personId, name: personName }, existing);
  const challengeId = await storeChallenge(svc, { sessionId: session.id, purpose: 'register', challenge: options.challenge });
  return { challengeId, options };
}

export async function finishPasskeyRegistration(
  svc: ServiceContext,
  rp: RelyingParty,
  session: ActiveSession,
  input: { challengeId: unknown; response: unknown; name: unknown },
): Promise<StoredPasskey | null> {
  const challenge = await consumeChallenge(svc, { id: input.challengeId, sessionId: session.id, purpose: 'register' });
  if (!challenge) return null;
  const passkey = await verifyRegistration(rp, input.response, challenge);
  if (!passkey) return null;
  const now = svc.clock();
  const name = passkeyName(input.name, 'Passkey');
  const fresh = sql`NOT EXISTS (SELECT 1 FROM ${hkPasskey} WHERE ${hkPasskey.id} = ${passkey.id})`;
  const [, rows] = await svc.db.batch([
    auditInsertWhere(svc, { actorPersonId: session.personId, action: 'passkey.add', target: passkey.id, detail: { name } }, fresh),
    svc.db.orm
      .insert(hkPasskey)
      .values({
        id: passkey.id,
        personId: session.personId,
        publicKey: passkey.publicKey,
        counter: passkey.counter,
        transports: JSON.stringify(passkey.transports),
        name,
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: hkPasskey.id }),
  ]);
  if (rows.length === 0) return null;
  return { ...passkey, personId: session.personId, name, createdAt: now, lastUsedAt: null };
}

/** Removes one of a person's passkeys, never the last one (checked in the same statement). */
export async function removePasskey(
  svc: ServiceContext,
  personId: string,
  passkeyId: string,
): Promise<'removed' | 'last' | 'not_found'> {
  const own = and(eq(hkPasskey.id, passkeyId), eq(hkPasskey.personId, personId));
  const notLast = sql`(SELECT count(*) FROM ${hkPasskey} WHERE ${hkPasskey.personId} = ${personId}) > 1`;
  const [, rows] = await svc.db.batch([
    auditInsertWhere(
      svc,
      { actorPersonId: personId, action: 'passkey.remove', target: passkeyId },
      sql`EXISTS (SELECT 1 FROM ${hkPasskey} WHERE ${own}) AND ${notLast}`,
    ),
    svc.db.orm.delete(hkPasskey).where(and(own, notLast)).returning({ id: hkPasskey.id }),
  ]);
  if (rows.length > 0) return 'removed';
  const exists = await svc.db.orm.select({ id: hkPasskey.id }).from(hkPasskey).where(own).get();
  return exists ? 'last' : 'not_found';
}

export async function renamePasskey(svc: ServiceContext, personId: string, passkeyId: string, name: unknown): Promise<boolean> {
  const rows = await svc.db.orm
    .update(hkPasskey)
    .set({ name: passkeyName(name, 'Passkey') })
    .where(and(eq(hkPasskey.id, passkeyId), eq(hkPasskey.personId, personId)))
    .returning({ id: hkPasskey.id });
  return rows.length > 0;
}
