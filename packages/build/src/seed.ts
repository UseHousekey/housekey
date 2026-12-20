import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { APP_ID_PATTERN, coreMigrations, MIGRATIONS_TABLE_DDL, PERMISSION_PATTERN, splitStatements } from '@housekey/core/internal';
import { BuildError } from './errors.js';
import { readText } from './files.js';
import { wranglerScript } from './wrangler.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SeedOptions {
  root: string;
  /** JSON file with roles and people; default the example that comes with this package. */
  file?: string;
  /** Address the invite links start with. */
  baseUrl?: string;
  /** How long the invites are valid: 1 to 30 days. */
  days?: number;
  /** The Node server's SQLite file, when seeding that instead of the local D1 database. */
  database?: string;
  /** Local state folder, as for `wrangler dev --persist-to`. */
  persistTo?: string;
  /** Another Wrangler configuration. */
  config?: string;
  /** Seed a SQLite file even when someone already set up a passkey in it, which suggests a real instance. */
  force?: boolean;
}

export interface SeedResult {
  links: { name: string; url: string }[];
  roles: number;
}

interface Seed {
  roles: { name: string; permissions?: string[] }[];
  people: { name: string; app?: string | null; roles?: string[]; settings?: Record<string, unknown> }[];
}

interface SeedTarget {
  execute(sql: string): void;
  appliedMigrations(): Set<string>;
  close(): void;
}

const q = (value: string | null) => (value === null ? 'NULL' : `'${value.replace(/'/g, "''")}'`);
const id = () => randomBytes(16).toString('base64url');

function readSeed(file: string): Seed {
  const fail = (message: string): never => {
    throw new BuildError(`seed file ${file}: ${message}`);
  };
  let data: Partial<Seed>;
  try {
    data = JSON.parse(readText(file)) as Partial<Seed>;
  } catch (err) {
    throw new BuildError(`cannot read ${file}: ${(err as Error).message}`);
  }
  const roles = data.roles ?? [];
  const people = data.people ?? [];
  if (!Array.isArray(roles) || !Array.isArray(people) || people.length === 0) fail('needs a "people" array');
  for (const role of roles) {
    if (typeof role.name !== 'string' || !role.name.trim()) fail('every role needs a name');
    for (const p of role.permissions ?? []) if (!PERMISSION_PATTERN.test(p)) fail(`invalid permission "${p}"`);
  }
  const names = new Set<string>();
  for (const person of people) {
    if (typeof person.name !== 'string' || !person.name.trim()) fail('every person needs a name');
    if (names.has(person.name)) fail(`duplicate person "${person.name}" (people are matched by name)`);
    names.add(person.name);
    if (person.app != null && !APP_ID_PATTERN.test(person.app)) fail(`invalid app id "${person.app}"`);
    for (const r of person.roles ?? []) if (!roles.some((role) => role.name === r)) fail(`unknown role "${r}" for ${person.name}`);
  }
  return { roles, people };
}

function sqliteTarget(file: string, force: boolean): SeedTarget {
  mkdirSync(dirname(file), { recursive: true });
  const database = new DatabaseSync(file, { timeout: 10_000 });
  const inUse = () => {
    const table = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hk_passkey'").get();
    return table !== undefined && database.prepare('SELECT 1 FROM hk_passkey LIMIT 1').get() !== undefined;
  };
  if (!force && inUse()) {
    database.close();
    throw new BuildError(`${file} has a passkey set up, so it looks like a real instance's database; seeding overwrites people with the same names. Add --force to seed it anyway`);
  }
  database.exec('PRAGMA journal_mode = WAL');
  return {
    execute: (sql) => database.exec(`BEGIN IMMEDIATE;\n${sql}\nCOMMIT;`),
    appliedMigrations() {
      database.exec(MIGRATIONS_TABLE_DDL);
      return new Set(database.prepare('SELECT id FROM hk_migrations').all().map((row) => String(row.id)));
    },
    close: () => database.close(),
  };
}

function d1Target({ root, persistTo, config }: SeedOptions): SeedTarget {
  const script = wranglerScript(root);
  const shared = [...(persistTo ? ['--persist-to', persistTo] : []), ...(config ? ['--config', config] : [])];
  const wrangler = (args: string[]): string => {
    const result = spawnSync(process.execPath, [script, 'd1', 'execute', 'DB', '--local', ...shared, ...args], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    });
    if (result.status !== 0) throw new BuildError(`wrangler failed:\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  return {
    execute(sql) {
      const dir = mkdtempSync(join(tmpdir(), 'hk-seed-'));
      const file = join(dir, 'seed.sql');
      try {
        writeFileSync(file, sql);
        wrangler(['--file', file, '--yes']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    appliedMigrations() {
      const results = JSON.parse(wrangler(['--json', '--command', `${MIGRATIONS_TABLE_DDL}; SELECT id FROM hk_migrations;`])) as { results?: { id?: string }[] }[];
      return new Set(results.flatMap((r) => r.results ?? []).flatMap((row) => (row.id ? [row.id] : [])));
    },
    close() {},
  };
}

/**
 * Fills a local database for development: applies pending framework migrations, marks setup
 * complete, creates or updates roles and people from a JSON file and gives each person a fresh
 * invite. Never touches a remote database.
 */
export function seedDatabase(options: SeedOptions, info: (message: string) => void = () => {}): SeedResult {
  const { file = join(import.meta.dirname, '../seed.example.json'), days = 7 } = options;
  const baseUrl = (options.baseUrl ?? 'http://localhost:8787').replace(/\/+$/, '');
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new BuildError('--days must be 1 to 30');
  if (options.database && (options.persistTo || options.config)) throw new BuildError('--database cannot be combined with --persist-to or --config');
  const seed = readSeed(file);
  const target = options.database ? sqliteTarget(options.database, options.force ?? false) : d1Target(options);
  try {
    const now = Date.now();
    const applied = target.appliedMigrations();
    for (const migration of coreMigrations.filter((m) => !applied.has(m.id))) {
      const statements = splitStatements(migration.sql).map((s) => (s.endsWith(';') ? s : `${s};`));
      target.execute([`INSERT INTO hk_migrations (id, applied_at) VALUES (${q(migration.id)}, ${now});`, ...statements].join('\n'));
      info(`applied migration ${migration.id}`);
    }

    const sql = [`UPDATE hk_setup SET completed_at = ${now}, generated_code = NULL WHERE id = 1 AND completed_at IS NULL;`];
    for (const role of seed.roles) {
      const permissions = JSON.stringify([...new Set(role.permissions ?? [])].sort());
      sql.push(
        `INSERT INTO hk_role (id, name, permissions, created_at) VALUES (${q(id())}, ${q(role.name)}, ${q(permissions)}, ${now}) ` +
          `ON CONFLICT(name) DO UPDATE SET permissions = excluded.permissions;`,
      );
    }
    const links = seed.people.map((person) => {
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
        `INSERT INTO hk_invite (id, person_id, token_hash, created_at, expires_at) VALUES (${q(id())}, ${personId}, ${q(tokenHash)}, ${now}, ${now + days * DAY_MS});`,
      );
      return { name: person.name, url: `${baseUrl}/join/${token}` };
    });
    target.execute(sql.join('\n'));
    return { links, roles: seed.roles.length };
  } finally {
    target.close();
  }
}
