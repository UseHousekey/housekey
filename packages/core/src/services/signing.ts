import type { ServiceContext } from './context.js';
import { metaKeyPair, signEs256 } from './meta-key.js';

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

export interface TokenSigner {
  /** The public keys, never the private parts. */
  publicKeys(): Promise<PublicJwk[]>;
  /** A compact JWS (`header.payload.signature`) with `alg: ES256` and the key's `kid`. */
  sign(payload: Record<string, unknown>): Promise<string>;
}

/** The instance's token signing key, created the first time it is needed and kept in `hk_meta`. */
export function tokenSigner(svc: ServiceContext): TokenSigner {
  const key = metaKeyPair(svc, SIGNING_KEY_META);
  return {
    async publicKeys() {
      const { stored } = await key();
      return [{ kty: 'EC', crv: 'P-256', x: stored.jwk.x, y: stored.jwk.y, kid: stored.kid, alg: 'ES256', use: 'sig' }];
    },
    async sign(payload) {
      const { stored, privateKey } = await key();
      return signEs256(privateKey, { alg: 'ES256', typ: 'JWT', kid: stored.kid }, payload);
    },
  };
}
