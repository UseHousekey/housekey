import { createHousekey, validateModules, type HkDb, type HousekeyApp, type HousekeyOptions } from '@housekey/core';
import { schema } from '@housekey/core/internal';
import { drizzle } from 'drizzle-orm/d1';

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

/**
 * Creates the Worker entry. Modules are checked right away, so a broken module stops the Worker
 * at startup. The core instance is built lazily on the first request of an isolate (the core then
 * runs pending migrations itself). Per request it passes the client IP from `CF-Connecting-IP` and
 * `ctx.waitUntil`.
 */
export function createWorker(options: CreateWorkerOptions = {}): ExportedHandler<CloudflareEnv> {
  validateModules(options.modules ?? []);
  let app: HousekeyApp | null = null;

  return {
    async fetch(request, env, ctx) {
      app ??= createHousekey({
        ...options,
        db: d1Db(env.DB),
        assets: { fetch: (req) => env.ASSETS.fetch(req) },
        config: { locale: env.LOCALE, setupCode: env.SETUP_CODE },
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
