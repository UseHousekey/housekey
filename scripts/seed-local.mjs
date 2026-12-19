// npm run seed:local [-- <seed.json>] [--base-url http://localhost:8787] [--days 7] [--persist-to <dir>] [--config <wrangler.jsonc>] [--database <file.db>] [--out <file.json>]
//
// Seeds the LOCAL D1 database used by `wrangler dev` through `wrangler d1 execute --local`, or with
// `--database` the SQLite file of the Node server (its DATABASE_PATH; stop the server or seed before it starts):
// applies pending core migrations, marks setup complete, creates or updates roles and people
// from a JSON file (default scripts/seed.example.json), creates a fresh invite per person and
// prints the join URLs (`--out` also writes them as JSON). `--persist-to` selects the local state
// directory, as for `wrangler dev --persist-to`, and `--config` another Wrangler configuration. It
// never touches a remote database.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { readCoreMigrations } from './bundle-migrations.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const DAY_MS = 24 * 60 * 60 * 1000;
const PERMISSION_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const APP_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
// Must equal MIGRATIONS_TABLE_DDL in packages/core/src/migrator.ts (checked by a test).
const MIGRATIONS_TABLE_DDL =
  'CREATE TABLE IF NOT EXISTS hk_migrations (id TEXT PRIMARY KEY NOT NULL, applied_at INTEGER NOT NULL)';

function parseArgs(argv) {
  const args = { file: join(root, 'scripts/seed.example.json'), baseUrl: 'http://localhost:8787', days: 7, persistTo: null, config: null, database: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--base-url') args.baseUrl = argv[++i];
    else if (argv[i] === '--days') args.days = Number(argv[++i]);
    else if (argv[i] === '--persist-to') args.persistTo = resolve(argv[++i]);
    else if (argv[i] === '--config') args.config = resolve(argv[++i]);
    else if (argv[i] === '--database') args.database = resolve(argv[++i]);
    else if (argv[i] === '--out') args.out = resolve(argv[++i]);
    else args.file = resolve(argv[i]);
  }
  args.baseUrl = args.baseUrl.replace(/\/+$/, '');
  return args;
}

function fail(message) {
  console.error(`seed:local: ${message}`);
  process.exit(1);
}

const wranglerPackage = createRequire(import.meta.url).resolve('wrangler/package.json');
const wranglerBin = join(dirname(wranglerPackage), JSON.parse(readFileSync(wranglerPackage, 'utf8')).bin.wrangler);

let persistArgs = [];
/** The Node server's SQLite file, when seeding that instead of local D1. */
let sqlite = null;

function wrangler(args) {
  const result = spawnSync(process.execPath, [wranglerBin, 'd1', 'execute', 'DB', '--local', ...persistArgs, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  if (result.status !== 0) fail(`wrangler failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function executeFile(sql) {
  if (sqlite) {
    sqlite.exec(`BEGIN IMMEDIATE;\n${sql}\nCOMMIT;`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'hk-seed-'));
  const file = join(dir, 'seed.sql');
  try {
    writeFileSync(file, sql);
    wrangler(['--file', file, '--yes']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const q = (value) => (value === null || value === undefined ? 'NULL' : `'${String(value).replace(/'/g, "''")}'`);
const id = () => randomBytes(16).toString('base64url');

function readSeed(file) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`cannot read ${file}: ${error.message}`);
  }
  const roles = data.roles ?? [];
  const people = data.people ?? [];
  if (!Array.isArray(roles) || !Array.isArray(people) || people.length === 0) fail('the seed file needs a "people" array');
  for (const role of roles) {
    if (typeof role.name !== 'string' || !role.name.trim()) fail('every role needs a name');
    for (const p of role.permissions ?? []) if (!PERMISSION_PATTERN.test(p)) fail(`invalid permission "${p}"`);
  }
  const names = new Set();
  for (const person of people) {
    if (typeof person.name !== 'string' || !person.name.trim()) fail('every person needs a name');
    if (names.has(person.name)) fail(`duplicate person "${person.name}" (people are matched by name)`);
    names.add(person.name);
    if (person.app != null && !APP_ID_PATTERN.test(person.app)) fail(`invalid app id "${person.app}"`);
    for (const r of person.roles ?? []) if (!roles.some((role) => role.name === r)) fail(`unknown role "${r}" for ${person.name}`);
  }
  return { roles, people };
}

function appliedMigrations() {
  if (sqlite) {
    sqlite.exec(MIGRATIONS_TABLE_DDL);
    return new Set(sqlite.prepare('SELECT id FROM hk_migrations').all().map((row) => row.id));
  }
  const out = wrangler(['--json', '--command', `${MIGRATIONS_TABLE_DDL}; SELECT id FROM hk_migrations;`]);
  const results = JSON.parse(out);
  return new Set(results.flatMap((r) => r.results ?? []).map((row) => row.id).filter(Boolean));
}

function applyMigrations(now) {
  const applied = appliedMigrations();
  const pending = readCoreMigrations().filter((m) => !applied.has(m.id));
  for (const m of pending) {
    const statements = m.sql
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => (s.endsWith(';') ? s : `${s};`));
    executeFile([`INSERT INTO hk_migrations (id, applied_at) VALUES (${q(m.id)}, ${now});`, ...statements].join('\n'));
    console.log(`Applied migration ${m.id}`);
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!Number.isInteger(args.days) || args.days < 1 || args.days > 30) fail('--days must be 1 to 30');
  const seed = readSeed(args.file);
  if (args.persistTo) persistArgs = ['--persist-to', args.persistTo];
  if (args.config) persistArgs.push('--config', args.config);
  if (args.database) {
    if (args.persistTo || args.config) fail('--database cannot be combined with --persist-to or --config');
    mkdirSync(dirname(args.database), { recursive: true });
    sqlite = new DatabaseSync(args.database, { timeout: 10_000 });
    sqlite.exec('PRAGMA journal_mode = WAL');
  }
  const now = Date.now();
  applyMigrations(now);

  const sql = [`UPDATE hk_setup SET completed_at = ${now}, generated_code = NULL WHERE id = 1 AND completed_at IS NULL;`];
  for (const role of seed.roles) {
    const permissions = JSON.stringify([...new Set(role.permissions ?? [])].sort());
    sql.push(
      `INSERT INTO hk_role (id, name, permissions, created_at) VALUES (${q(id())}, ${q(role.name)}, ${q(permissions)}, ${now}) ` +
        `ON CONFLICT(name) DO UPDATE SET permissions = excluded.permissions;`,
    );
  }
  const links = [];
  for (const person of seed.people) {
    const name = q(person.name);
    const personId = `(SELECT id FROM hk_person WHERE name = ${name})`;
    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    sql.push(
      `INSERT INTO hk_person (id, name, app_id, settings, created_at) SELECT ${q(id())}, ${name}, NULL, '{}', ${now} ` +
        `WHERE NOT EXISTS (SELECT 1 FROM hk_person WHERE name = ${name});`,
      `UPDATE hk_person SET app_id = ${q(person.app ?? null)}, settings = ${q(JSON.stringify(person.settings ?? {}))}, disabled_at = NULL WHERE name = ${name};`,
      `DELETE FROM hk_person_role WHERE person_id = ${personId};`,
      ...(person.roles ?? []).map(
        (r) => `INSERT OR IGNORE INTO hk_person_role (person_id, role_id) SELECT ${personId}, id FROM hk_role WHERE name = ${q(r)};`,
      ),
      `UPDATE hk_invite SET revoked_at = ${now} WHERE person_id = ${personId} AND used_at IS NULL AND revoked_at IS NULL;`,
      `INSERT INTO hk_invite (id, person_id, token_hash, created_at, expires_at) VALUES (${q(id())}, ${personId}, ${q(tokenHash)}, ${now}, ${now + args.days * DAY_MS});`,
    );
    links.push({ name: person.name, url: `${args.baseUrl}/join/${token}` });
  }
  executeFile(sql.join('\n'));
  if (args.out) writeFileSync(args.out, JSON.stringify(links, null, 2));

  sqlite?.close();
  console.log(`\nSeeded ${seed.people.length} people and ${seed.roles.length} roles into ${args.database ?? 'the local D1 database'}.`);
  console.log(`Invite links (valid ${args.days} days, single use):\n`);
  for (const link of links) console.log(`  ${link.name.padEnd(12)} ${link.url}`);
  console.log(args.database ? '\nStart the Node server with this DATABASE_PATH and open a link to join.' : '\nStart the dev server with `npm run dev` and open a link to join.');
}

main();
