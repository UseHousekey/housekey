import { env } from 'cloudflare:workers';
import { d1Db } from '@housekey/cloudflare';
import type { HkDb } from '@housekey/core/internal';

/** Drops every framework and module table so a test starts from an empty database. */
export async function emptyDb(): Promise<HkDb> {
  const { results } = await env.DB.prepare(
    "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
  ).all<{ name: string; type: string }>();
  if (results.length > 0) {
    await env.DB.batch([
      env.DB.prepare('PRAGMA defer_foreign_keys = on'),
      ...results.map((r) => env.DB.prepare(`DROP ${r.type === 'view' ? 'VIEW' : 'TABLE'} "${r.name}"`)),
    ]);
  }
  return d1Db(env.DB);
}

/** Runs one SQL statement on the test database, bypassing the core. */
export async function execute(sql: string, ...params: unknown[]): Promise<void> {
  await env.DB.prepare(sql).bind(...params).run();
}

/** Reads rows from the test database, bypassing the core. */
export async function queryRows<T>(sql: string, ...params: unknown[]): Promise<T[]> {
  const { results } = await env.DB.prepare(sql).bind(...params).all<T>();
  return results;
}
