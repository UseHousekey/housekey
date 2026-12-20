// EXAMPLE: the hello service as a Worker, for a remote module with a service binding target.
import { helloHandler } from './app.ts';
import { jwksKeys } from './verify.ts';

interface Env {
  HOUSEKEY_ORIGIN: string;
  MODULE_ID?: string;
  JWKS_URL?: string;
}

let handle: ((request: Request) => Promise<Response>) | undefined;

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const origin = env.HOUSEKEY_ORIGIN.replace(/\/+$/, '');
    handle ??= helloHandler({ issuer: origin, audience: env.MODULE_ID ?? 'hello', keys: jwksKeys(env.JWKS_URL ?? `${origin}/api/hk/jwks`) });
    return handle(request);
  },
};
