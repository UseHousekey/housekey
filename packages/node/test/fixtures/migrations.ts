import type { Migration } from '@housekey/core/internal';

export const counterMigration: Migration = {
  id: 'test/0001_counter',
  sql: `CREATE TABLE test_counter (id INTEGER PRIMARY KEY, note TEXT NOT NULL);
--> statement-breakpoint
INSERT INTO test_counter (note) VALUES ('applied');`,
};
