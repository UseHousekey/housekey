// Runs in a separate process on the built packages, so the database tests can use a file from several processes at once.
//   migrate <file> <startAt>: waits until the wall clock reaches startAt, then migrates.
//   hold-lock <file> <ms>: takes the write lock, prints "locked", keeps it for ms, then commits.
import { coreMigrations, migrate } from '@housekey/core/internal';
import { openDatabase, sqliteDb } from '@housekey/node';
import { counterMigration } from './migrations.ts';

const [mode, file, arg] = process.argv.slice(2) as [string, string, string];
const database = openDatabase(file);

if (mode === 'migrate') {
  while (Date.now() < Number(arg)) await new Promise((resolve) => setTimeout(resolve, 1));
  await migrate(sqliteDb(database), [...coreMigrations, counterMigration]);
  console.log('migrated');
} else {
  database.exec('BEGIN IMMEDIATE');
  database.exec("INSERT INTO lock_test (note) VALUES ('from the other process')");
  console.log('locked');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(arg));
  database.exec('COMMIT');
}
database.close();
