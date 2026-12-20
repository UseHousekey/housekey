// EXAMPLE: a remote module's service. Housekey has already checked the session and the permission;
// this service only trusts the signed token, never a cookie or another header.
import { TokenError, verifyToken, type HousekeyClaims, type KeyLookup } from './verify.ts';

export interface HelloOptions {
  /** Housekey's address, the tokens' `iss`. */
  issuer: string;
  /** The module id in Housekey, the tokens' `aud`. */
  audience: string;
  keys: KeyLookup;
  /** The current time in seconds, for tests; the system clock by default. */
  now?: () => number;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

function greeting(claims: HousekeyClaims): string {
  const allowed = claims.permissions.length > 0 ? `, you may: ${claims.permissions.join(', ')}` : '';
  return `Hello ${claims.name}${allowed}`;
}

/** Answers requests the way a remote module's service does: verify the token, then use its claims. */
export function helloHandler(options: HelloOptions): (request: Request) => Promise<Response> {
  return async (request) => {
    const auth = request.headers.get('Authorization') ?? '';
    const token = /^Bearer ([A-Za-z0-9._-]+)$/.exec(auth)?.[1];
    let claims: HousekeyClaims;
    try {
      if (!token) throw new TokenError('no token');
      claims = await verifyToken(token, { issuer: options.issuer, audience: options.audience, keys: options.keys, ...(options.now ? { now: options.now() } : {}) });
    } catch (err) {
      if (!(err instanceof TokenError)) throw err;
      console.warn(`hello: token refused: ${err.message}`);
      return json({ error: 'invalid_token' }, 401);
    }

    const url = new URL(request.url);
    if (url.pathname === '/' && request.method === 'GET') {
      return json({ message: greeting(claims), person: { id: claims.sub, name: claims.name }, permissions: claims.permissions, viewAs: claims.viewAs });
    }
    // Shows what reaches the service: no cookie, no identity headers, only the token.
    if (url.pathname === '/headers' && request.method === 'GET') {
      return json({ headers: [...request.headers.keys()].sort() });
    }
    if (url.pathname === '/echo') {
      if (claims.viewAs && request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'view_as_read_only' }, 403);
      const body = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text();
      return json({ method: request.method, path: url.pathname, query: url.search, body, contentType: request.headers.get('Content-Type') });
    }
    return json({ error: 'not_found' }, 404);
  };
}
