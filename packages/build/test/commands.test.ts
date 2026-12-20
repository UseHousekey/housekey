import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedDatabase } from '../src/seed';
import { buildWorkspaces, workspacesToBuild } from '../src/workspaces';

const BIN = join(import.meta.dirname, '../bin/housekey-build.mjs');

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'housekey commands-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(rel: string, content: unknown): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), typeof content === 'string' ? content : JSON.stringify(content));
}

function run(...args: string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8' });
}

describe('workspaces', () => {
  it('builds the workspaces the instance lists, in that order, when they have a build script', () => {
    write('package.json', { workspaces: ['libs/*', './apps/*', 'empty/*', '!apps/old'] });
    for (const folder of ['apps/b', 'apps/a', 'apps/old', 'libs/shared']) write(`${folder}/package.json`, { scripts: { build: 'x' } });
    write('apps/plain/package.json', {});
    write('apps/README.md', 'no workspace');
    write('other/package.json', { scripts: { build: 'x' } });
    expect(workspacesToBuild(root)).toEqual(['libs/shared', 'apps/a', 'apps/b']);
  });

  it('has nothing to build without workspaces', () => {
    write('package.json', {});
    expect(workspacesToBuild(root)).toEqual([]);
  });

  it('runs the build script in the workspace and stops when it fails', () => {
    write('package.json', { workspaces: ['apps/*'] });
    write('apps/my app/package.json', { name: 'my-app', scripts: { build: 'node build.mjs' } });
    write('apps/my app/build.mjs', "import { writeFileSync } from 'node:fs'; writeFileSync('built.txt', 'yes');");
    buildWorkspaces(root);
    expect(readFileSync(join(root, 'apps/my app/built.txt'), 'utf8')).toBe('yes');
    write('apps/my app/build.mjs', 'process.exit(3);');
    expect(() => buildWorkspaces(root)).toThrow('building apps/my app failed');
  });
});

describe('seedDatabase', () => {
  it('seeds a SQLite file twice without duplicating people, with fresh links', () => {
    const database = join(root, 'data/housekey.db');
    const first = seedDatabase({ root, database, baseUrl: 'http://localhost:1234/' });
    const second = seedDatabase({ root, database });
    expect(first.links.map((l) => l.name)).toEqual(['Alice', 'Bob', 'Grandma']);
    expect(first.links[0]!.url).toMatch(/^http:\/\/localhost:1234\/join\/[\w-]{43}$/);
    expect(second.links[0]!.url).not.toBe(first.links[0]!.url);
    const db = new DatabaseSync(database);
    try {
      expect(db.prepare('SELECT name FROM hk_person ORDER BY name').all().map((r) => r.name)).toEqual(['Alice', 'Bob', 'Grandma']);
      expect(db.prepare('SELECT count(*) AS n FROM hk_invite WHERE revoked_at IS NULL').get()!.n).toBe(3);
      expect(db.prepare('SELECT completed_at FROM hk_setup').get()!.completed_at).toBeTypeOf('number');
    } finally {
      db.close();
    }
  });

  it('refuses a database where someone set up a passkey, unless forced', () => {
    const database = join(root, 'real.db');
    seedDatabase({ root, database });
    const db = new DatabaseSync(database);
    db.exec("INSERT INTO hk_passkey (id, person_id, public_key, counter, transports, name, created_at) SELECT 'k', id, 'x', 0, '[]', 'Key', 0 FROM hk_person LIMIT 1");
    db.close();
    expect(() => seedDatabase({ root, database })).toThrow('has a passkey set up');
    expect(seedDatabase({ root, database, force: true }).links).toHaveLength(3);
  });

  it('explains what is wrong with a seed file', () => {
    write('seed.json', { people: [{ name: 'Alice', roles: ['family'] }] });
    expect(() => seedDatabase({ root, database: join(root, 'x.db'), file: join(root, 'seed.json') })).toThrow('unknown role "family" for Alice');
  });
});

describe('housekey-build', { timeout: 30_000 }, () => {
  it('bundles a server entry', () => {
    write('package.json', {});
    write('src/generated/registry.ts', 'export const apps = [];\n');
    write('src/server.ts', "const text: string = 'hello from the bundle';\nconsole.log(text);\n");
    const result = run('server');
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('server bundle written to dist/server/server.mjs');
    expect(spawnSync(process.execPath, [join(root, 'dist/server/server.mjs')], { encoding: 'utf8' }).stdout).toBe('hello from the bundle\n');
  });

  it('checks the modules it is given, for repositories that hold only a module', () => {
    write('src/index.ts', "import { env } from 'cloudflare:workers';\nexport const lights = env;\n");
    const result = run('check-modules', 'src/index.ts');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('src/index.ts imports "cloudflare:workers"');
    write('src/index.ts', 'export const lights = {};\n');
    expect(run('check-modules', 'src/index.ts').status).toBe(0);
  });

  it('checks run_worker_first before the size, then needs the build output and wrangler', () => {
    write('wrangler.jsonc', { assets: { run_worker_first: ['/'] } });
    expect(run('check-size').stderr).toContain('"/join/*"');
    write('wrangler.jsonc', { assets: { run_worker_first: true } });
    expect(run('check-size').stderr).toContain('dist/assets not found; run housekey-build first');
    expect(run('check-size', '--config', 'wrangler.jsonc').stderr).toContain('wrangler is not installed');
  });

  it('prints its version and help', () => {
    const { version } = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')) as { version: string };
    expect(run('--version').stdout.trim()).toBe(version);
    expect(run('help').stdout).toContain('check-modules');
  });

  it('refuses unknown commands and options with a plain message', () => {
    for (const [args, message] of [
      [['bild'], 'unknown command "bild"'],
      [['--confg', 'x'], 'unknown option "--confg" (see housekey-build --help)'],
      [['check-size'], 'no wrangler.jsonc found'],
      [['check-size', '--config', 'x.jsonc'], 'x.jsonc not found'],
      [['server'], 'src/generated/registry.ts not found; run housekey-build first'],
      [['apps'], "package.json not found in "],
      [[], 'housekey.apps.json not found in '],
      [['seed', '--database', 'x.db', '--days', '0'], '--days must be 1 to 30'],
      [['check-modules'], 'no src/worker.ts or src/server.ts'],
      [['check-modules', 'nope.ts'], 'nope.ts not found'],
      [['server', 'nope.ts'], 'bundling nope.ts failed'],
    ] as const) {
      const result = run(...args);
      expect(result.status, args.join(' ')).toBe(1);
      expect(result.stderr).toContain(message);
      expect(result.stderr).not.toMatch(/\n\s+at /);
    }
  });
});
