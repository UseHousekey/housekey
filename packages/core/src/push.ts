import { base64url } from './crypto.js';
import { signEs256 } from './services/meta-key.js';

export const PUSH_LIMITS = {
  /** Longest subscription endpoint accepted, in bytes. */
  endpointBytes: 2048,
  titleLength: 120,
  bodyLength: 1000,
  tagLength: 64,
  urlLength: 512,
  /** One `aes128gcm` record of 4096 bytes, minus the 86-byte header, the padding delimiter and the 16-byte tag. */
  payloadBytes: 3993,
  /** Notifications per person per module per hour. */
  perPersonPerHour: 30,
  /** Devices one call sends to on Cloudflare: a free Worker may make 50 outgoing requests per invocation. */
  cloudflareDevices: 40,
  defaultTtl: 86_400,
  /** What push services keep at most (FCM: four weeks). */
  maxTtl: 2_419_200,
  /** How long a VAPID token is reused for one push service. */
  vapidCacheMs: 12 * 60 * 60_000,
  /** A token's lifetime: longer than it is reused, well under the 24 hours RFC 8292 allows. */
  vapidLifetimeMs: 16 * 60 * 60_000,
} as const;

const EXACT_HOSTS = new Set(['fcm.googleapis.com', 'updates.push.services.mozilla.com']);
const HOST_SUFFIXES = ['.push.apple.com', '.notify.windows.com'];

/**
 * Whether an endpoint belongs to one of the browsers' push services: Google (Chrome, Edge on
 * Android, most Android browsers), Apple, Mozilla and Microsoft. `https:` on the default port, no
 * credentials, and a host that is one of these exactly or ends with one of the suffixes. Anything
 * else, private and literal addresses included, is refused, so the server never posts to an address
 * a browser made up.
 */
export function isKnownPushService(url: URL): boolean {
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '' || url.hash !== '') return false;
  const host = url.hostname;
  if (EXACT_HOSTS.has(host)) return true;
  return HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length && !host.slice(0, -suffix.length).endsWith('.'));
}

/** How push messages leave the server: the fixed allowlist and the global `fetch`, except in the framework's own tests. */
export interface PushTransport {
  allowed(url: URL): boolean;
  fetch(request: Request): Promise<Response>;
}

const defaultPushTransport: PushTransport = Object.freeze({
  allowed: isKnownPushService,
  fetch: (request: Request) => fetch(request),
});

function ownTransport(options: object): PushTransport | undefined {
  // Own property only: a value planted on Object.prototype must not turn the allowlist off.
  return Object.hasOwn(options, TEST_PUSH_TRANSPORT) ? (options as { [TEST_PUSH_TRANSPORT]?: PushTransport })[TEST_PUSH_TRANSPORT] : undefined;
}

/**
 * Where tests put a stand-in for the push services on the options of `createHousekey` and
 * `createLiveHub`. A symbol, so no configuration, environment variable or JSON can reach it; a registered
 * one, so two bundled copies of this file (a test build mixing sources and built files) agree on it.
 */
export const TEST_PUSH_TRANSPORT: unique symbol = Symbol.for('housekey.testPushTransport');

/** The transport an options object asks for: the stand-in only when a test put one there. */
export function pushTransportOf(options: object): PushTransport {
  return ownTransport(options) ?? defaultPushTransport;
}

/** The test stand-in of `options`, if any, to spread into the options of another factory. */
export function testPushTransportOption(options: object): { [TEST_PUSH_TRANSPORT]?: PushTransport } {
  const given = ownTransport(options);
  return given ? { [TEST_PUSH_TRANSPORT]: given } : {};
}

export function base64urlDecode(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** A subscription as a browser hands it over (`PushSubscription.toJSON()`), checked. */
export interface PushSubscriptionInput {
  /** The endpoint as the URL parser writes it. */
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Checks a subscription; the message says what is wrong. */
export function checkSubscription(input: unknown, allowed: (url: URL) => boolean): { ok: true; value: PushSubscriptionInput } | { ok: false; message: string } {
  const fail = (message: string) => ({ ok: false as const, message });
  if (typeof input !== 'object' || input === null) return fail('Send { endpoint, keys: { p256dh, auth } }');
  const { endpoint, keys } = input as { endpoint?: unknown; keys?: unknown };
  if (typeof endpoint !== 'string' || endpoint === '') return fail('endpoint must be a URL');
  if (new TextEncoder().encode(endpoint).byteLength > PUSH_LIMITS.endpointBytes) return fail(`endpoint is longer than ${PUSH_LIMITS.endpointBytes} bytes`);
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return fail('endpoint must be a URL');
  }
  if (url.href.length > PUSH_LIMITS.endpointBytes || !allowed(url)) return fail('endpoint is not a known push service');
  if (typeof keys !== 'object' || keys === null) return fail('keys must be { p256dh, auth }');
  const { p256dh, auth } = keys as { p256dh?: unknown; auth?: unknown };
  const point = typeof p256dh === 'string' ? base64urlDecode(p256dh) : null;
  if (!point || point.byteLength !== 65 || point[0] !== 4) return fail('keys.p256dh must be an uncompressed P-256 point (65 bytes, base64url)');
  const secret = typeof auth === 'string' ? base64urlDecode(auth) : null;
  if (!secret || secret.byteLength !== 16) return fail('keys.auth must be 16 bytes, base64url');
  return { ok: true, value: { endpoint: url.href, p256dh: base64url(point), auth: base64url(secret) } };
}

const encoder = new TextEncoder();

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function hkdf(salt: Uint8Array<ArrayBuffer>, ikm: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, bytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}

const RECORD_SIZE = 4096;

/** The sender's side of one message: an ephemeral ECDH key pair and its public point. Tests pass fixed ones. */
export interface EncryptionKeys {
  privateKey: CryptoKey;
  /** The uncompressed public point, 65 bytes. */
  publicKey: Uint8Array<ArrayBuffer>;
}

/**
 * Encrypts a push message for one subscription as RFC 8291 describes (`aes128gcm`, RFC 8188, one
 * record): a fresh ECDH key pair and salt per message, unless `options` fixes them.
 */
export async function encryptPayload(
  plaintext: Uint8Array,
  subscription: { p256dh: string; auth: string },
  options: { salt?: Uint8Array<ArrayBuffer>; keys?: EncryptionKeys } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const uaPublic = base64urlDecode(subscription.p256dh);
  const authSecret = base64urlDecode(subscription.auth);
  if (!uaPublic || uaPublic.byteLength !== 65 || !authSecret || authSecret.byteLength !== 16) throw new TypeError('not a valid push subscription');
  if (plaintext.byteLength > RECORD_SIZE - 86 - 17) throw new RangeError('push payload too large');
  let keys = options.keys;
  if (!keys) {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
    keys = { privateKey: pair.privateKey, publicKey: new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer) };
  }
  const salt = options.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits(ecdhParams(uaKey), keys.privateKey, 256));
  const keyInfo = concat(encoder.encode('WebPush: info\0'), uaPublic, keys.publicKey);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const cek = await hkdf(salt, ikm, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(plaintext, new Uint8Array([2]))));
  const header = new Uint8Array(21);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header.set(salt, 0);
  header[20] = keys.publicKey.byteLength;
  return concat(header, keys.publicKey, ciphertext);
}

/** The `vapid` Authorization header value of RFC 8292. */
export function vapidAuthorization(token: string, publicKey: string): string {
  return `vapid t=${token}, k=${publicKey}`;
}

/** A VAPID token (RFC 8292): an ES256 JWT for the push service's origin, from the instance origin. */
export function vapidToken(privateKey: CryptoKey, audience: string, subject: string, now: number): Promise<string> {
  return signEs256(privateKey, { typ: 'JWT', alg: 'ES256' }, { aud: audience, exp: Math.floor((now + PUSH_LIMITS.vapidLifetimeMs) / 1000), sub: subject });
}

/**
 * The `Topic` header for a tag: push services keep only the newest undelivered message per topic,
 * and allow at most 32 base64url characters. A tag that already fits is used as is, others are hashed.
 */
export async function pushTopic(tag: string): Promise<string> {
  if (/^[A-Za-z0-9_-]{1,32}$/.test(tag)) return tag;
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(tag)))).slice(0, 32);
}

/** `{ name: 'ECDH', public }`; the Workers type definitions spell the member differently from the runtime. */
export function ecdhParams(publicKey: CryptoKey): Parameters<typeof crypto.subtle.deriveBits>[0] {
  return { name: 'ECDH', public: publicKey } as unknown as Parameters<typeof crypto.subtle.deriveBits>[0];
}
