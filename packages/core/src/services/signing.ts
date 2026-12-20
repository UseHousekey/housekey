import { eq } from 'drizzle-orm';
import { base64url } from '../crypto.js';
import { hkMeta } from '../schema.js';
import type { ServiceContext } from './context.js';

/** The `hk_meta` row that holds the ES256 key remote-module tokens are signed with. */
export const SIGNING_KEY_META = 'remote_signing_key';

/** A public key as published at `/api/hk/jwks`. */
export interface PublicJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  kid: string;
  alg: 'ES256';
  use: 'sig';
}

interface StoredKey {
  kid: string;
  /** The private key as a JWK (`kty`, `crv`, `x`, `y`, `d`). */
  jwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string; d: string };
}

export interface TokenSigner {
  /** The public keys, never the private parts. */
  publicKeys(): Promise<PublicJwk[]>;
  /** A compact JWS (`header.payload.signature`) with `alg: ES256` and the key's `kid`. */
  sign(payload: Record<string, unknown>): Promise<string>;
}

type Key = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

const encoder = new TextEncoder();

function encodeJson(value: unknown): string {
  return base64url(encoder.encode(JSON.stringify(value)));
}

/** RFC 7638 thumbprint: SHA-256 over the required members in lexicographic order. */
async function thumbprint(jwk: { crv: string; kty: string; x: string; y: string }): Promise<string> {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(canonical))));
}

function parseStored(value: string): StoredKey {
  const notP256 = new Error(`housekey: the signing key in hk_meta (${SIGNING_KEY_META}) is not a P-256 key`);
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
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as { privateKey: Key };
  const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as { x?: string; y?: string; d?: string };
  if (!jwk.x || !jwk.y || !jwk.d) throw new Error('housekey: could not export the generated signing key');
  const key = { kty: 'EC' as const, crv: 'P-256' as const, x: jwk.x, y: jwk.y, d: jwk.d };
  return { kid: await thumbprint(key), jwk: key };
}

/**
 * The instance's token signing key, created the first time it is needed and kept in `hk_meta`.
 * Racing first uses (other isolates or processes) each insert only if no key exists yet and then
 * read the row back, so they all end up with the one that was stored first. Loaded once per core;
 * a failed load is retried next time.
 */
export function tokenSigner(svc: ServiceContext): TokenSigner {
  let loaded: Promise<{ stored: StoredKey; privateKey: Key }> | null = null;
  const read = async () => {
    const row = await svc.db.orm.select({ value: hkMeta.value }).from(hkMeta).where(eq(hkMeta.key, SIGNING_KEY_META)).get();
    return row ? parseStored(row.value) : null;
  };
  const load = async () => {
    let stored = await read();
    if (!stored) {
      const fresh = await generate();
      await svc.db.orm.insert(hkMeta).values({ key: SIGNING_KEY_META, value: JSON.stringify(fresh) }).onConflictDoNothing();
      stored = await read();
      if (!stored) throw new Error('housekey: the signing key could not be stored');
    }
    const privateKey = await crypto.subtle.importKey('jwk', { ...stored.jwk, ext: false }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    return { stored, privateKey };
  };
  const key = () =>
    (loaded ??= load().catch((err: unknown) => {
      loaded = null;
      throw err;
    }));
  return {
    async publicKeys() {
      const { stored } = await key();
      return [{ kty: 'EC', crv: 'P-256', x: stored.jwk.x, y: stored.jwk.y, kid: stored.kid, alg: 'ES256', use: 'sig' }];
    },
    async sign(payload) {
      const { stored, privateKey } = await key();
      const input = `${encodeJson({ alg: 'ES256', typ: 'JWT', kid: stored.kid })}.${encodeJson(payload)}`;
      // Web Crypto returns r || s (64 bytes), which is exactly the JWS encoding of an ES256 signature.
      const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, encoder.encode(input));
      return `${input}.${base64url(new Uint8Array(signature))}`;
    },
  };
}

