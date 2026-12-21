import { base64url, base64urlDecode, ecdhParams, isKnownPushService, type NotifyRecord, type ObservingPushTransport, type PushPayload } from '@housekey/core/internal';

/** A request the instance sent to a push service, as the test stand-in received it. */
export interface PushRequest {
  endpoint: string;
  headers: Record<string, string>;
  /** The encrypted body. */
  body: Uint8Array;
  /** How the request treats a redirect: the framework never follows one. */
  redirect: Request['redirect'];
}

/** The answer of the stand-in push service: a status, or a function of the request (which may wait). */
export type PushAnswer = number | ((request: PushRequest) => number | Promise<number>);

export interface PushStandIn {
  transport: ObservingPushTransport;
  requests: PushRequest[];
  notified: NotifyRecord[];
  answer: PushAnswer;
}

/** Push services as the instance under test sees them: the real allowlist, no network, every request recorded. */
export function pushStandIn(): PushStandIn {
  const standIn: PushStandIn = {
    requests: [],
    notified: [],
    answer: 201,
    transport: {
      allowed: isKnownPushService,
      async fetch(request) {
        const headers: Record<string, string> = {};
        request.headers.forEach((value, name) => (headers[name] = value));
        const recorded: PushRequest = { endpoint: request.url, headers, body: new Uint8Array(await request.arrayBuffer()), redirect: request.redirect };
        standIn.requests.push(recorded);
        const status = typeof standIn.answer === 'function' ? await standIn.answer(recorded) : standIn.answer;
        return new Response(null, { status });
      },
      observe(record) {
        standIn.notified.push(record);
      },
    },
  };
  return standIn;
}

/** A device's push keys as a browser makes them: the private key stays with the test. */
export interface TestPushKeys {
  privateKey: CryptoKey;
  /** Uncompressed public point, base64url. */
  p256dh: string;
  /** 16 random bytes, base64url. */
  auth: string;
}

export async function makePushKeys(): Promise<TestPushKeys> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  return { privateKey: pair.privateKey, p256dh: base64url(raw), auth: base64url(crypto.getRandomValues(new Uint8Array(16))) };
}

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

/**
 * Decrypts a Web Push message body (`aes128gcm`, one record) as the browser would, with the
 * device's keys. Rejects when it was not encrypted for them.
 */
export async function decryptPush(body: Uint8Array, keys: TestPushKeys): Promise<string> {
  const salt = body.slice(0, 16);
  const idLength = body[20]!;
  const senderPublic = body.slice(21, 21 + idLength);
  const ciphertext = body.slice(21 + idLength);
  const uaPublic = base64urlDecode(keys.p256dh)!;
  const authSecret = base64urlDecode(keys.auth)!;
  const encoder = new TextEncoder();
  const senderKey = await crypto.subtle.importKey('raw', senderPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits(ecdhParams(senderKey), keys.privateKey, 256));
  const ikm = await hkdf(authSecret, ecdh, concat(encoder.encode('WebPush: info\0'), uaPublic, senderPublic), 32);
  const cek = await hkdf(salt, ikm, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, aes, ciphertext));
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  if (padded[end] !== 2) throw new Error('not the last record of a push message');
  return new TextDecoder().decode(padded.slice(0, end));
}

/** A signed-in device with notifications turned on. */
export interface TestPushDevice {
  /** The subscription's endpoint, on a real push service host (nothing is sent there). */
  endpoint: string;
  keys: TestPushKeys;
  /** Every notification sent to this device so far, decrypted. */
  received(): Promise<PushPayload[]>;
}

export function pushDevice(standIn: PushStandIn, endpoint: string, keys: TestPushKeys): TestPushDevice {
  return {
    endpoint,
    keys,
    async received() {
      const mine = standIn.requests.filter((r) => r.endpoint === endpoint);
      return Promise.all(mine.map(async (r) => JSON.parse(await decryptPush(r.body, keys)) as PushPayload));
    },
  };
}
