// A software passkey authenticator (ES256, "none" attestation) for tests.

type CborValue = number | string | Uint8Array | CborValue[] | Map<CborValue, CborValue> | { [key: string]: CborValue };

function cborHead(major: number, length: number): number[] {
  if (length < 24) return [(major << 5) | length];
  if (length < 0x100) return [(major << 5) | 24, length];
  if (length < 0x10000) return [(major << 5) | 25, length >> 8, length & 0xff];
  return [(major << 5) | 26, (length >>> 24) & 0xff, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff];
}

function cbor(value: CborValue): number[] {
  if (typeof value === 'number') return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (typeof value === 'string') {
    const bytes = new TextEncoder().encode(value);
    return [...cborHead(3, bytes.length), ...bytes];
  }
  if (value instanceof Uint8Array) return [...cborHead(2, value.length), ...value];
  if (Array.isArray(value)) return [...cborHead(4, value.length), ...value.flatMap(cbor)];
  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value);
  return [...cborHead(5, entries.length), ...entries.flatMap(([k, v]) => [...cbor(k), ...cbor(v)])];
}

export function b64url(bytes: Uint8Array | ArrayBuffer): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const b of view) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function concat(...parts: (Uint8Array | number[])[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

function derInteger(bytes: Uint8Array): number[] {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const trimmed = [...bytes.slice(start)];
  if (trimmed[0]! & 0x80) trimmed.unshift(0);
  return [0x02, trimmed.length, ...trimmed];
}

/** WebCrypto signs ECDSA as raw r||s; WebAuthn wants DER. */
function rawToDer(raw: Uint8Array): Uint8Array {
  const body = [...derInteger(raw.slice(0, 32)), ...derInteger(raw.slice(32))];
  return Uint8Array.from([0x30, body.length, ...body]);
}

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

export interface SoftPasskey {
  id: string;
  rpId: string;
  origin: string;
  counter: number;
  /** The user handle (`user.id` of the creation options) it was registered with; assertions return it, as passkeys do. */
  userHandle: string | null;
  /** Response to `navigator.credentials.create()` for the given creation options. */
  register(options: { challenge: string; user?: { id: string } }, overrides?: { origin?: string; userVerified?: boolean }): Promise<RegistrationResponse>;
  /** Response to `navigator.credentials.get()` for the given request options; `userHandle` null leaves it out. */
  assert(options: { challenge: string }, overrides?: { origin?: string; userVerified?: boolean; userHandle?: string | null }): Promise<AuthenticationResponse>;
}

export interface RegistrationResponse {
  id: string;
  rawId: string;
  type: 'public-key';
  response: { clientDataJSON: string; attestationObject: string; transports: string[] };
  clientExtensionResults: Record<string, never>;
  authenticatorAttachment: 'platform';
}

export interface AuthenticationResponse {
  id: string;
  rawId: string;
  type: 'public-key';
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string };
  clientExtensionResults: Record<string, never>;
  authenticatorAttachment: 'platform';
}

export async function softPasskey(origin = 'https://hk.test'): Promise<SoftPasskey> {
  const rpId = new URL(origin).hostname;
  const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', keys.publicKey)) as JsonWebKey;
  const credentialId = crypto.getRandomValues(new Uint8Array(32));
  const id = b64url(credentialId);
  const coseKey = new Map<CborValue, CborValue>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, fromB64url(jwk.x!)],
    [-3, fromB64url(jwk.y!)],
  ]);

  const clientData = (type: string, challenge: string, at: string) =>
    new TextEncoder().encode(JSON.stringify({ type, challenge, origin: at, crossOrigin: false }));
  const flags = (uv: boolean) => FLAG_UP | (uv ? FLAG_UV : 0);
  const counterBytes = (n: number) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];

  const passkey: SoftPasskey = {
    id,
    rpId,
    origin,
    counter: 0,
    userHandle: null,
    async register(options, overrides = {}) {
      passkey.userHandle = options.user?.id ?? null;
      const rpIdHash = await sha256(new TextEncoder().encode(rpId));
      const authData = concat(
        rpIdHash,
        [flags(overrides.userVerified ?? true) | FLAG_AT],
        counterBytes(0),
        new Uint8Array(16),
        [credentialId.length >> 8, credentialId.length & 0xff],
        credentialId,
        cbor(coseKey),
      );
      const attestationObject = Uint8Array.from(cbor({ fmt: 'none', attStmt: {}, authData }));
      return {
        id,
        rawId: id,
        type: 'public-key',
        response: {
          clientDataJSON: b64url(clientData('webauthn.create', options.challenge, overrides.origin ?? origin)),
          attestationObject: b64url(attestationObject),
          transports: ['internal'],
        },
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
      };
    },
    async assert(options, overrides = {}) {
      passkey.counter += 1;
      const rpIdHash = await sha256(new TextEncoder().encode(rpId));
      const authData = concat(rpIdHash, [flags(overrides.userVerified ?? true)], counterBytes(passkey.counter));
      const clientDataJSON = clientData('webauthn.get', options.challenge, overrides.origin ?? origin);
      const signed = concat(authData, await sha256(clientDataJSON));
      const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, signed));
      const userHandle = overrides.userHandle === undefined ? passkey.userHandle : overrides.userHandle;
      return {
        id,
        rawId: id,
        type: 'public-key',
        response: {
          clientDataJSON: b64url(clientDataJSON),
          authenticatorData: b64url(authData),
          signature: b64url(rawToDer(raw)),
          ...(userHandle === null ? {} : { userHandle }),
        },
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
      };
    },
  };
  return passkey;
}
