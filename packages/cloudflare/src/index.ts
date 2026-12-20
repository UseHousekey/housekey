import { createHousekey, validateModules, type HkDb, type HousekeyApp, type HousekeyOptions, type ServiceFetcher } from '@housekey/core';
import { schema } from '@housekey/core/internal';
import { d1Drizzle as drizzle } from '@housekey/core/drivers';

/** The bindings and variables the Worker reads (see `wrangler.jsonc`). */
export interface CloudflareEnv {
  DB: D1Database;
  ASSETS: Fetcher;
  LOCALE?: string;
  SETUP_CODE?: string;
}

/** Core options other than the ones the adapter builds from the environment; passed through as is. */
export type CreateWorkerOptions = Omit<HousekeyOptions, 'db' | 'assets' | 'config'>;

interface PreparedBatchItem {
  getQuery(): { sql: string; params: unknown[] };
  mapResult(result: unknown, isFromBatch: boolean): unknown;
}

/** Wraps a D1 binding in the core's database port. */
export function d1Db(d1: D1Database): HkDb {
  const orm = drizzle(d1, { schema });
  return {
    orm,
    // drizzle-orm 0.45's D1 batch fails on raw `sql` queries with parameters (it reads a
    // prepared statement that raw queries don't have), so statements are prepared here.
    batch: async (queries) => {
      const prepared = queries.map((q) => (q as unknown as { _prepare(): PreparedBatchItem })._prepare());
      const statements = prepared.map((p) => {
        const query = p.getQuery();
        return d1.prepare(query.sql).bind(...query.params);
      });
      const results = await d1.batch(statements);
      return results.map((result, i) => prepared[i]!.mapResult(result, true)) as never;
    },
  };
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Plain HTTP on a real hostname would send invite tokens in clear and use them up for nothing (the
 * browser drops the `Secure` session cookie), so it never reaches the core: reads are redirected to
 * HTTPS, anything else is refused. Loopback hosts stay on HTTP for `wrangler dev`. This belongs in
 * the adapter, not the core: behind a TLS-terminating proxy a Node adapter sees `http:` for every request.
 */
export function plainHttpResponse(request: Request): Response | null {
  const url = new URL(request.url);
  if (url.protocol !== 'http:' || LOOPBACK_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost')) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 403 });
  url.protocol = 'https:';
  return new Response(null, { status: 308, headers: { Location: url.href, 'Cache-Control': 'no-store' } });
}

/** A variable or secret of the Worker's environment; bindings (objects) don't count. */
function stringVar(env: CloudflareEnv, name: string): string | undefined {
  const value: unknown = (env as unknown as Record<string, unknown>)[name];
  return Object.hasOwn(env, name) && typeof value === 'string' ? value : undefined;
}

/** A service binding (another Worker) of the environment; variables and other bindings don't count. */
function serviceBinding(env: CloudflareEnv, name: string): ServiceFetcher | undefined {
  if (!Object.hasOwn(env, name)) return undefined;
  const value: unknown = (env as unknown as Record<string, unknown>)[name];
  if (typeof value !== 'object' || value === null || typeof (value as { fetch?: unknown }).fetch !== 'function') return undefined;
  const binding = value as ServiceFetcher;
  return { fetch: (request) => binding.fetch(request) };
}

/**
 * Creates the Worker entry. Modules are checked right away, so a broken module stops the Worker
 * at startup. The core instance is built lazily on the first request of an isolate (the core then
 * runs pending migrations itself), with module secrets and the service bindings of remote modules read
 * from the Worker's environment (both are fixed per deployment). Plain HTTP is redirected to HTTPS first. Per request it passes the
 * client IP from `CF-Connecting-IP` and `ctx.waitUntil`.
 */
export function createWorker(options: CreateWorkerOptions = {}): ExportedHandler<CloudflareEnv> {
  validateModules(options.modules ?? []);
  let app: HousekeyApp | null = null;

  return {
    async fetch(request, env, ctx) {
      const insecure = plainHttpResponse(request);
      if (insecure) return insecure;
      app ??= createHousekey({
        ...options,
        db: d1Db(env.DB),
        assets: { fetch: (req) => env.ASSETS.fetch(req) },
        config: {
          locale: env.LOCALE,
          setupCode: env.SETUP_CODE,
          secrets: (id) => stringVar(env, id),
          services: (name) => serviceBinding(env, name),
        },
      });
      return app.fetch(request, {
        platform: {
          clientIp: request.headers.get('CF-Connecting-IP'),
          waitUntil: (promise) => ctx.waitUntil(promise),
        },
      });
    },
  };
}
