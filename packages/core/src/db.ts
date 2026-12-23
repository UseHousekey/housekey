import type { BatchItem, BatchResponse } from 'drizzle-orm/batch';
import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';

/**
 * Drizzle's query builder without its relational `orm.query` API: building that from the schema
 * costs CPU in every new Worker isolate, and Housekey reads with the query builder only.
 */
export type HkOrm = BaseSQLiteDatabase<'async', unknown>;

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
