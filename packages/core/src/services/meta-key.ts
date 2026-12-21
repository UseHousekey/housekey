import { eq } from 'drizzle-orm';
import { base64url } from '../crypto.js';
import { hkMeta } from '../schema.js';
import type { ServiceContext } from './context.js';

/** A P-256 private key as a JWK (`kty`, `crv`, `x`, `y`, `d`). */
export interface P256Jwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  d: string;
}

export interface StoredKey {
  /** RFC 7638 thumbprint of the public key. */
  kid: string;
  jwk: P256Jwk;
}

export interface LoadedKey {
  stored: StoredKey;
  /** For ECDSA P-256 signatures (ES256); not extractable. */
  privateKey: CryptoKey;
}

const encoder = new TextEncoder();

/** RFC 7638 thumbprint: SHA-256 over the required members in lexicographic order. */
async function thumbprint(jwk: { crv: string; kty: string; x: string; y: string }): Promise<string> {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(canonical))));
}

function parseStored(metaKey: string, value: string): StoredKey {
  const notP256 = new Error(`housekey: the key in hk_meta (${metaKey}) is not a P-256 key`);
  let parsed: Partial<StoredKey>;
  try {
    parsed = JSON.parse(value) as Partial<StoredKey>;
  } catch {
    // The parser's message quotes the text, which holds the private key.
    throw notP256;
  }
  const jwk = parsed?.jwk;
  if (typeof parsed?.kid !== 'string' || !jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string' || typeof jwk.d !== 'string') {
    throw notP256;
  }
  return { kid: parsed.kid, jwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d } };
}

async function generate(): Promise<StoredKey> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as { x?: string; y?: string; d?: string };
  if (!jwk.x || !jwk.y || !jwk.d) throw new Error('housekey: could not export a generated key');
  const key = { kty: 'EC' as const, crv: 'P-256' as const, x: jwk.x, y: jwk.y, d: jwk.d };
  return { kid: await thumbprint(key), jwk: key };
}

/**
 * A P-256 signing key of the instance, created the first time it is needed and kept in `hk_meta`
 * under `metaKey` (the remote-module token key, the Web Push key). Racing first uses (other isolates
 * or processes) each insert only if no key exists yet and then read the row back, so they all end
 * up with the one that was stored first. Loaded once per returned function; a failed load is
 * retried next time.
 */
export function metaKeyPair(svc: Pick<ServiceContext, 'db'>, metaKey: string): () => Promise<LoadedKey> {
  let loaded: Promise<LoadedKey> | null = null;
  const read = async () => {
    const row = await svc.db.orm.select({ value: hkMeta.value }).from(hkMeta).where(eq(hkMeta.key, metaKey)).get();
    return row ? parseStored(metaKey, row.value) : null;
  };
  const load = async (): Promise<LoadedKey> => {
    let stored = await read();
    if (!stored) {
      const fresh = await generate();
      await svc.db.orm.insert(hkMeta).values({ key: metaKey, value: JSON.stringify(fresh) }).onConflictDoNothing();
      stored = await read();
      if (!stored) throw new Error(`housekey: the key ${metaKey} could not be stored`);
    }
    const privateKey = await crypto.subtle.importKey('jwk', { ...stored.jwk, ext: false }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    return { stored, privateKey };
  };
  return () =>
    (loaded ??= load().catch((err: unknown) => {
      loaded = null;
      throw err;
    }));
}

/** Signs `header.payload` as a compact JWS with ES256. */
export async function signEs256(privateKey: CryptoKey, header: Record<string, unknown>, payload: Record<string, unknown>): Promise<string> {
  const encode = (value: unknown) => base64url(encoder.encode(JSON.stringify(value)));
  const input = `${encode(header)}.${encode(payload)}`;
  // Web Crypto returns r || s (64 bytes), which is exactly the JWS encoding of an ES256 signature.
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, encoder.encode(input));
  return `${input}.${base64url(new Uint8Array(signature))}`;
}
