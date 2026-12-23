import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransport,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { base64url, newId } from '../crypto.js';
import { hkChallenge, hkPasskey } from '../schema.js';
import type { ServiceContext } from './context.js';

export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const CEREMONY_TIMEOUT_MS = 2 * 60 * 1000;
const RP_NAME = 'Housekey';

let library: Promise<typeof import('@simplewebauthn/server')> | null = null;

/**
 * The WebAuthn library and its certificate parsers make up about half the bundle and build ASN.1
 * schemas when they load, which a Worker would pay at every isolate start. Only passkey ceremonies
 * need them, so they load on the first one.
 */
function webauthnLibrary(): Promise<typeof import('@simplewebauthn/server')> {
  library ??= import('@simplewebauthn/server');
  return library;
}

/** Whether a passkey ceremony loaded the WebAuthn library in this isolate yet; for tests. */
export function libraryLoaded(): boolean {
  return library !== null;
}

export type ChallengePurpose = 'setup-register' | 'register' | 'stepup' | 'signin';

/** Relying party for a request: passkeys are bound to the request's host name and origin. */
export interface RelyingParty {
  id: string;
  origin: string;
}

export function relyingParty(request: Request): RelyingParty {
  const url = new URL(request.url);
  return { id: url.hostname, origin: url.origin };
}

export interface StoredPasskey {
  id: string;
  personId: string;
  publicKey: string;
  counter: number;
  transports: string[];
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface NewPasskey {
  id: string;
  publicKey: string;
  counter: number;
  transports: string[];
}

function parseTransports(text: string): string[] {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

function fromBase64url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export async function listPasskeys(svc: ServiceContext, personId: string): Promise<StoredPasskey[]> {
  const rows = await svc.db.orm.select().from(hkPasskey).where(eq(hkPasskey.personId, personId)).orderBy(hkPasskey.createdAt);
  return rows.map((r) => ({ ...r, transports: parseTransports(r.transports) }));
}

/**
 * Stores a challenge bound to a session (null during setup) and a purpose; valid for 5 minutes. Passkey
 * sign-in stores none: its challenges are self-checking, and a `signin` row only records one as used.
 */
export async function storeChallenge(
  svc: ServiceContext,
  input: { id?: string; sessionId: string | null; purpose: ChallengePurpose; challenge: string },
): Promise<string> {
  const id = input.id ?? newId(svc.random);
  await svc.db.orm.insert(hkChallenge).values({
    id,
    sessionId: input.sessionId,
    purpose: input.purpose,
    challenge: input.challenge,
    expiresAt: svc.clock() + CHALLENGE_TTL_MS,
  });
  return id;
}

/**
 * Deletes a live challenge and returns it, so it is used at most once, before the response is
 * verified. A challenge only matches the session and purpose it was issued for; `signin` rows are
 * never consumed here.
 */
export async function consumeChallenge(
  svc: ServiceContext,
  input: { id: unknown; sessionId: string | null; purpose: ChallengePurpose },
): Promise<string | null> {
  if (typeof input.id !== 'string' || input.id.length > 64) return null;
  const rows = await svc.db.orm
    .delete(hkChallenge)
    .where(
      and(
        eq(hkChallenge.id, input.id),
        eq(hkChallenge.purpose, input.purpose),
        input.sessionId === null ? isNull(hkChallenge.sessionId) : eq(hkChallenge.sessionId, input.sessionId),
        gt(hkChallenge.expiresAt, svc.clock()),
      ),
    )
    .returning({ challenge: hkChallenge.challenge });
  return rows[0]?.challenge ?? null;
}

export async function registrationOptions(
  svc: ServiceContext,
  rp: RelyingParty,
  user: { id: string; name: string },
  exclude: readonly StoredPasskey[],
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const { generateRegistrationOptions } = await webauthnLibrary();
  return generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: rp.id,
    userID: new TextEncoder().encode(user.id),
    userName: user.name,
    userDisplayName: user.name,
    challenge: Uint8Array.from(svc.random(32)),
    timeout: CEREMONY_TIMEOUT_MS,
    attestationType: 'none',
    excludeCredentials: exclude.map((p) => ({ id: p.id, transports: p.transports as AuthenticatorTransport[] })),
    // Discoverable, so the admin can also sign in with it on a device that has no session.
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
}

/** Verifies a registration response; null when it is malformed or does not verify. */
export async function verifyRegistration(rp: RelyingParty, response: unknown, expectedChallenge: string): Promise<NewPasskey | null> {
  if (!response || typeof response !== 'object') return null;
  const { verifyRegistrationResponse } = await webauthnLibrary();
  try {
    const result = await verifyRegistrationResponse({
      response: response as RegistrationResponseJSON,
      expectedChallenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.id,
      requireUserVerification: true,
    });
    if (!result.verified) return null;
    const { credential } = result.registrationInfo;
    return {
      id: credential.id,
      publicKey: base64url(credential.publicKey),
      counter: credential.counter,
      transports: credential.transports ?? [],
    };
  } catch {
    return null;
  }
}

/**
 * Assertion options; with `allow` null the authenticator offers its own passkeys for this site
 * (discoverable credentials). `challenge` replaces the random one.
 */
export async function authenticationOptions(
  svc: ServiceContext,
  rp: RelyingParty,
  allow: readonly StoredPasskey[] | null,
  challenge: Uint8Array<ArrayBuffer> = Uint8Array.from(svc.random(32)),
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const { generateAuthenticationOptions } = await webauthnLibrary();
  return generateAuthenticationOptions({
    rpID: rp.id,
    challenge,
    timeout: CEREMONY_TIMEOUT_MS,
    allowCredentials: allow?.map((p) => ({ id: p.id, transports: p.transports as AuthenticatorTransport[] })),
    userVerification: 'required',
  });
}

/** The credential id an assertion claims to come from, if the response is well-formed enough to say. */
export function assertionCredentialId(response: unknown): string | null {
  const id = (response as { id?: unknown } | null)?.id;
  return typeof id === 'string' && id.length > 0 && id.length <= 1024 ? id : null;
}

/** Verifies an assertion against a stored passkey; returns the new signature counter, or null. */
export async function verifyAssertion(
  rp: RelyingParty,
  response: unknown,
  expectedChallenge: string,
  passkey: StoredPasskey,
): Promise<number | null> {
  const { verifyAuthenticationResponse } = await webauthnLibrary();
  try {
    const result = await verifyAuthenticationResponse({
      response: response as AuthenticationResponseJSON,
      expectedChallenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.id,
      requireUserVerification: true,
      credential: {
        id: passkey.id,
        publicKey: fromBase64url(passkey.publicKey),
        counter: passkey.counter,
        transports: passkey.transports as AuthenticatorTransport[],
      },
    });
    return result.verified ? result.authenticationInfo.newCounter : null;
  } catch {
    return null;
  }
}

/** Insert for a newly registered passkey, for use inside a batch. */
export function passkeyInsert(svc: ServiceContext, personId: string, passkey: NewPasskey, name: string) {
  return svc.db.orm.insert(hkPasskey).values({
    id: passkey.id,
    personId,
    publicKey: passkey.publicKey,
    counter: passkey.counter,
    transports: JSON.stringify(passkey.transports),
    name,
    createdAt: svc.clock(),
  });
}

/** Same as `passkeyInsert`, but only writes when `condition` holds (used by the setup claim). */
export function passkeyInsertWhere(svc: ServiceContext, personId: string, passkey: NewPasskey, name: string, condition: ReturnType<typeof sql>) {
  return svc.db.orm.run(sql`INSERT INTO ${hkPasskey} (id, person_id, public_key, counter, transports, name, created_at)
    SELECT ${passkey.id}, ${personId}, ${passkey.publicKey}, ${passkey.counter}, ${JSON.stringify(passkey.transports)}, ${name}, ${svc.clock()}
    WHERE ${condition}`);
}

export const MAX_PASSKEY_NAME_LENGTH = 64;

export function passkeyName(value: unknown, fallback: string): string {
  const name = typeof value === 'string' ? value.trim().slice(0, MAX_PASSKEY_NAME_LENGTH) : '';
  return name || fallback;
}
