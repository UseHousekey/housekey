// EXAMPLE: verifying the token Housekey sends to a remote module, with Web Crypto only (no packages).
// Works on Node, Deno, Bun and Cloudflare Workers. In a larger service a JWT library such as `jose`
// does the same: pin the algorithm to ES256 and check issuer and audience.

/** The claims of a Housekey token. */
export interface HousekeyClaims {
  /** The Housekey address the person used, such as `https://home.example.com`. */
  iss: string;
  /** The person's id. */
  sub: string;
  /** The module id: the token is meant for this service only. */
  aud: string;
  name: string;
  /** The person's permissions that start with `<module id>.`. */
  permissions: string[];
  /** True while an admin views the app as this person; such requests only read. */
  viewAs: boolean;
  iat: number;
  exp: number;
  jti: string;
  /** Only when the module asked for the client IP; `null` when Housekey doesn't know it. */
  ip?: string | null;
}

export interface PublicKeyJwk {
  kty: string;
  crv?: string;
  x?: string;
  y?: string;
  kid?: string;
  alg?: string;
}

/** Finds the public key for a `kid`; `undefined` when there is none. */
export type KeyLookup = (kid: string) => Promise<PublicKeyJwk | undefined>;

export interface VerifyOptions {
  /** Housekey's address, exactly as the token's `iss`: `https://home.example.com`. */
  issuer: string;
  /** The module id this service serves. */
  audience: string;
  keys: KeyLookup;
  /** The current time in seconds; the system clock by default. */
  now?: number;
  /** Tolerated clock difference in seconds; 30 by default. */
  clockSkewSeconds?: number;
}

/** A token that must not be accepted; `message` says why (for logs, not for the response). */
export class TokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenError';
  }
}

const MAX_LIFETIME_SECONDS = 300;

function decode(part: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) throw new TokenError('not base64url');
  const base64 = part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw new TokenError('not base64url');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJson(part: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(decode(part)));
  } catch {
    throw new TokenError('malformed token');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TokenError('malformed token');
  return value as Record<string, unknown>;
}

/** Verifies a token from `Authorization: Bearer …` and returns its claims, or throws a `TokenError`. */
export async function verifyToken(token: string, options: VerifyOptions): Promise<HousekeyClaims> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new TokenError('malformed token');
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = decodeJson(headerPart);
  // Pinned: never let the token choose its algorithm (`none`, or HS256 keyed with the public key).
  if (header.alg !== 'ES256') throw new TokenError(`algorithm ${String(header.alg)} is not accepted`);
  if (header.crit !== undefined) throw new TokenError('unsupported critical header');
  if (typeof header.kid !== 'string') throw new TokenError('no key id');
  const jwk = await options.keys(header.kid);
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y || (jwk.alg !== undefined && jwk.alg !== 'ES256')) {
    throw new TokenError('unknown key');
  }
  const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const signature = decode(signaturePart);
  if (signature.length !== 64) throw new TokenError('bad signature');
  const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  if (!(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, signed))) throw new TokenError('bad signature');

  const claims = decodeJson(payloadPart);
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const skew = options.clockSkewSeconds ?? 30;
  // Checked after the signature, so these values come from Housekey and are safe to log.
  if (claims.iss !== options.issuer) throw new TokenError(`wrong issuer: expected ${options.issuer}, got ${String(claims.iss)}`);
  if (claims.aud !== options.audience) throw new TokenError(`wrong audience: expected ${options.audience}, got ${String(claims.aud)}`);
  if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number') throw new TokenError('no expiry');
  if (claims.exp + skew <= now) throw new TokenError('expired');
  if (claims.iat - skew > now) throw new TokenError('issued in the future');
  if (claims.exp - claims.iat > MAX_LIFETIME_SECONDS) throw new TokenError('lifetime too long');
  if (typeof claims.sub !== 'string' || typeof claims.name !== 'string' || !Array.isArray(claims.permissions) || typeof claims.viewAs !== 'boolean') {
    throw new TokenError('missing claims');
  }
  return claims as unknown as HousekeyClaims;
}

/**
 * Reads public keys from Housekey's `/api/hk/jwks`, keeps them for `cacheMs`, and fetches again
 * for an unknown key id at most every `minRefreshMs` (so forged key ids can't flood Housekey). A
 * failed fetch keeps the old keys and is retried after `minRefreshMs`.
 */
export function jwksKeys(jwksUrl: string, options: { cacheMs?: number; minRefreshMs?: number; fetch?: typeof fetch } = {}): KeyLookup {
  const cacheMs = options.cacheMs ?? 5 * 60_000;
  const minRefreshMs = options.minRefreshMs ?? 30_000;
  const get = options.fetch ?? fetch;
  let keys: PublicKeyJwk[] = [];
  let checkedAt = -Infinity;
  let pending: Promise<void> | null = null;
  const refresh = () =>
    (pending ??= (async () => {
      checkedAt = Date.now();
      try {
        const res = await get(jwksUrl, { headers: { Accept: 'application/json' } });
        if (!res.ok) throw new Error(`answered ${res.status}`);
        const body = (await res.json()) as { keys?: unknown };
        keys = Array.isArray(body.keys) ? (body.keys as PublicKeyJwk[]) : [];
      } catch (err) {
        console.warn(`could not fetch the key set from ${jwksUrl}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        pending = null;
      }
    })());
  return async (kid) => {
    const age = Date.now() - checkedAt;
    let key = keys.find((k) => k.kid === kid);
    if (age > cacheMs || (!key && age > minRefreshMs)) {
      await refresh();
      key = keys.find((k) => k.kid === kid);
    }
    return key;
  };
}
