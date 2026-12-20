// Tests for the EXAMPLE hello service: token checks and what the handler answers.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { helloHandler } from '../src/app.ts';
import worker from '../src/worker.ts';
import { jwksKeys, verifyToken, type KeyLookup, type PublicKeyJwk } from '../src/verify.ts';

const ISSUER = 'https://home.example.com';
const NOW = 1_800_000_000;

let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});

function b64url(bytes: Uint8Array | string): string {
  const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  return Buffer.from(data).toString('base64url');
}

/** A key pair like Housekey's, and a function that signs tokens with it as Housekey does. */
async function issuer(kid = 'key-1') {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const { x, y } = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  const jwk: PublicKeyJwk = { kty: 'EC', crv: 'P-256', x: x!, y: y!, kid, alg: 'ES256' };
  const sign = async (claims: Record<string, unknown>, header: Record<string, unknown> = { alg: 'ES256', typ: 'JWT', kid }) => {
    const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(input));
    return `${input}.${b64url(new Uint8Array(signature))}`;
  };
  return { jwk, sign };
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { iss: ISSUER, sub: 'p1', aud: 'hello', name: 'Alice', permissions: ['hello.greet'], viewAs: false, iat: NOW, exp: NOW + 60, jti: 'j1', ...overrides };
}

async function setUp() {
  const housekey = await issuer();
  const keys: KeyLookup = async (kid) => (kid === housekey.jwk.kid ? housekey.jwk : undefined);
  const handle = helloHandler({ issuer: ISSUER, audience: 'hello', keys, now: () => NOW });
  const call = (token: string | null, path = '/', init: RequestInit = {}) =>
    handle(new Request(`http://localhost${path}`, { ...init, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers as Record<string, string>) } }));
  return { housekey, keys, call };
}

describe('the hello service', () => {
  it('greets the person named in a valid token, with their permissions', async () => {
    const { housekey, call } = await setUp();
    const res = await call(await housekey.sign(claims()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ message: 'Hello Alice, you may: hello.greet', person: { id: 'p1', name: 'Alice' }, permissions: ['hello.greet'], viewAs: false });
  });

  it('echoes a request and refuses writes during view-as', async () => {
    const { housekey, call } = await setUp();
    const res = await call(await housekey.sign(claims()), '/echo?x=1', { method: 'POST', body: 'hi', headers: { 'Content-Type': 'text/plain' } });
    expect(await res.json()).toEqual({ method: 'POST', path: '/echo', query: '?x=1', body: 'hi', contentType: 'text/plain' });
    const viewed = await call(await housekey.sign(claims({ viewAs: true })), '/echo', { method: 'POST', body: 'hi' });
    expect(viewed.status).toBe(403);
  });

  it('rejects a missing, expired, forged or misdirected token with 401', async () => {
    const { housekey, call } = await setUp();
    const other = await issuer();
    const valid = await housekey.sign(claims());
    const [header, payload, signature] = valid.split('.') as [string, string, string];
    const publicJwkText = JSON.stringify(housekey.jwk);
    const hmacKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(publicJwkText), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const hsInput = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: 'key-1' }))}.${payload}`;
    const hs256 = `${hsInput}.${b64url(new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(hsInput))))}`;
    const cases: Record<string, string | null> = {
      'no token': null,
      'not a JWT': 'abc',
      expired: await housekey.sign(claims({ iat: NOW - 120, exp: NOW - 60 })),
      'issued in the future': await housekey.sign(claims({ iat: NOW + 120, exp: NOW + 180 })),
      'too long a lifetime': await housekey.sign(claims({ exp: NOW + 3600 })),
      'wrong audience': await housekey.sign(claims({ aud: 'notes' })),
      'wrong issuer': await housekey.sign(claims({ iss: 'https://evil.example' })),
      'signed by another key with the same kid': await other.sign(claims(), { alg: 'ES256', typ: 'JWT', kid: 'key-1' }),
      'unknown kid': await other.sign(claims(), { alg: 'ES256', typ: 'JWT', kid: 'key-2' }),
      'changed payload': `${header}.${b64url(JSON.stringify(claims({ name: 'Mallory' })))}.${signature}`,
      'alg none': `${b64url(JSON.stringify({ alg: 'none', typ: 'JWT', kid: 'key-1' }))}.${payload}.`,
      'HS256 keyed with the public key': hs256,
      'no claims': await housekey.sign({ iss: ISSUER, aud: 'hello', iat: NOW, exp: NOW + 60 }),
      'bad base64 signature': `${header}.${payload}.A`,
      'crit header': await housekey.sign(claims(), { alg: 'ES256', typ: 'JWT', kid: 'key-1', crit: ['exp'] }),
    };
    for (const [name, token] of Object.entries(cases)) {
      const res = await call(token);
      expect(res.status, name).toBe(401);
      expect(await res.json(), name).toEqual({ error: 'invalid_token' });
    }
    expect((await call(valid)).status).toBe(200);
    expect(warn.mock.calls.map((c) => String(c[0]))).toContain('hello: token refused: wrong issuer: expected https://home.example.com, got https://evil.example');
  });

  it('runs as a Worker too', async () => {
    const res = await worker.fetch(new Request('https://hello.housekey.internal/'), { HOUSEKEY_ORIGIN: 'https://home.example.com' });
    expect(res.status).toBe(401);
  });

  it('accepts a small clock difference', async () => {
    const { housekey, keys } = await setUp();
    const token = await housekey.sign(claims());
    await expect(verifyToken(token, { issuer: ISSUER, audience: 'hello', keys, now: NOW + 85 })).resolves.toMatchObject({ name: 'Alice' });
    await expect(verifyToken(token, { issuer: ISSUER, audience: 'hello', keys, now: NOW + 95 })).rejects.toThrow('expired');
    await expect(verifyToken(token, { issuer: ISSUER, audience: 'hello', keys, now: NOW - 25 })).resolves.toMatchObject({ name: 'Alice' });
  });
});

describe('jwksKeys', () => {
  it('keeps going when the key set cannot be fetched: no throw, at most one try per minRefreshMs', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const keys = jwksKeys('https://home.example.com/api/hk/jwks', { fetch: fetch as unknown as typeof globalThis.fetch, minRefreshMs: 10_000 });
    expect(await keys('a')).toBeUndefined();
    expect(await keys('a')).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(['could not fetch the key set from https://home.example.com/api/hk/jwks: fetch failed']);

    const handle = helloHandler({ issuer: ISSUER, audience: 'hello', keys, now: () => NOW });
    const housekey = await issuer('a');
    const res = await handle(new Request('http://localhost/', { headers: { Authorization: `Bearer ${await housekey.sign(claims(), { alg: 'ES256', typ: 'JWT', kid: 'a' })}` } }));
    expect(res.status).toBe(401);
  });

  it('keeps the cached keys when a refetch fails', async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      let status = 200;
      const fetch = vi.fn(async () => (status === 200 ? Response.json({ keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y', kid: 'a' }] }) : new Response(null, { status })));
      const keys = jwksKeys('https://home.example.com/api/hk/jwks', { fetch: fetch as unknown as typeof globalThis.fetch, cacheMs: 60_000 });
      expect(await keys('a')).toMatchObject({ kid: 'a' });
      status = 503;
      vi.setSystemTime(61_000);
      expect(await keys('a')).toMatchObject({ kid: 'a' });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caches the key set and refetches an unknown kid at most every minRefreshMs', async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const fetch = vi.fn(async () => Response.json({ keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y', kid: 'a' }] }));
      const keys = jwksKeys('https://home.example.com/api/hk/jwks', { fetch: fetch as unknown as typeof globalThis.fetch, cacheMs: 60_000, minRefreshMs: 10_000 });
      expect(await keys('a')).toMatchObject({ kid: 'a' });
      expect(await keys('a')).toMatchObject({ kid: 'a' });
      expect(await keys('unknown')).toBeUndefined();
      expect(fetch).toHaveBeenCalledTimes(1);
      vi.setSystemTime(11_000);
      expect(await keys('unknown')).toBeUndefined();
      expect(fetch).toHaveBeenCalledTimes(2);
      vi.setSystemTime(80_000);
      await keys('a');
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
