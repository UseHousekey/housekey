import type { BatchItem, BatchResponse } from 'drizzle-orm/batch';
import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';
import type { HkSchema } from './schema.js';

export type HkOrm = BaseSQLiteDatabase<'async', unknown, HkSchema>;

export type HkBatchItems = [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]];

/**
 * Database port implemented by each adapter (D1 on Cloudflare, libsql later).
 * `batch` runs its statements atomically, in order. The core never reads `run()` metadata;
 * row-hit checks use `RETURNING`. Selects inside a batch must not return two columns with the same
 * name: D1 returns batch rows as objects keyed by column name.
 */
export interface HkDb {
  orm: HkOrm;
  batch<T extends HkBatchItems>(queries: T): Promise<BatchResponse<T>>;
}
