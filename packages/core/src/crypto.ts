export type RandomBytes = (length: number) => Uint8Array;

export const defaultRandom: RandomBytes = (length) => crypto.getRandomValues(new Uint8Array(length));

export function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function hex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (const b of view) out += b.toString(16).padStart(2, '0');
  return out;
}

/** 128-bit random id, base64url. */
export function newId(random: RandomBytes = defaultRandom): string {
  return base64url(random(16));
}

/** 256-bit random secret token, base64url. */
export function newToken(random: RandomBytes = defaultRandom): string {
  return base64url(random(32));
}

export async function sha256Hex(value: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

/** Compares two strings without an early exit on the first difference. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

let comparisonKey: Promise<CryptoKey> | null = null;

/**
 * Whether a presented secret equals the expected one, in constant time: both are signed with a
 * random HMAC key made once per process and the two digests are compared, so neither the length nor
 * the first differing character of the expected value shows in the time taken.
 */
export async function secretsEqual(presented: string, expected: string): Promise<boolean> {
  comparisonKey ??= crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']) as Promise<CryptoKey>;
  const key = await comparisonKey;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.sign('HMAC', key, encoder.encode(presented)),
    crypto.subtle.sign('HMAC', key, encoder.encode(expected)),
  ]);
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < left.length; i++) diff |= left[i]! ^ (right[i] ?? 0);
  return diff === 0;
}
