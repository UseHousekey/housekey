import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * The server the end-to-end tests run against: `wrangler dev` (default) or the Node server
 * (`HK_E2E_TARGET=node`, set by playwright.node.config.ts). The tests are the same for both.
 */
export const TARGET: 'cloudflare' | 'node' = process.env.HK_E2E_TARGET === 'node' ? 'node' : 'cloudflare';

const FRAMEWORK = join(import.meta.dirname, '..');
/**
 * An owner's instance (a copy of the starter with the packages installed) to test instead of this
 * repository, set by `npm run test:starter`. It is built with its own installed tools and serves
 * only its own apps and modules, so only the tests tagged @instance run against it.
 */
export const INSTANCE = process.env.HK_E2E_INSTANCE ? resolve(process.env.HK_E2E_INSTANCE) : undefined;
export const ROOT = INSTANCE ?? FRAMEWORK;
const STATE_ROOT = TARGET === 'node' ? join(ROOT, 'dist/e2e-node') : join(ROOT, '.wrangler');
export const PERSIST_DIR = join(STATE_ROOT, 'e2e');
export const ADMIN_PERSIST_DIR = join(STATE_ROOT, 'e2e-admin');
export const ONE_APP_PERSIST_DIR = join(STATE_ROOT, 'e2e-one-app');
const NODE_SERVER = join(ROOT, INSTANCE ? 'dist/server/server.mjs' : 'dist/test/server/server.mjs');
const NODE_SERVER_ONE_APP = INSTANCE ? NODE_SERVER : join(ROOT, 'dist/test/server/server-one-app.mjs');
const WRANGLER = join(ROOT, 'node_modules/wrangler/bin/wrangler.js');
const HOUSEKEY_BUILD = join(ROOT, INSTANCE ? 'node_modules/@housekey/build/bin/housekey-build.mjs' : 'packages/build/bin/housekey-build.mjs');
export const TEST_CONFIG = join(ROOT, INSTANCE ? 'wrangler.jsonc' : 'test/wrangler.jsonc');
/** Same as the test configuration, but the Worker serves only the notes app; on an instance, its own configuration with its one app. */
export const ONE_APP_CONFIG = INSTANCE ? TEST_CONFIG : join(ROOT, 'test/wrangler.one-app.jsonc');
/** The secret of the test module `probe` (test/probe-modules.ts); `unconfigured` gets none. */
export const PROBE_TOKEN = 'probe-token-for-e2e';
const HELLO_SERVICE = join(FRAMEWORK, 'examples/services/hello/src/server.ts');
const TEST_BUILD_ARGS = ['--config', 'test/housekey.apps.json', '--out', 'dist/test/assets', '--registry', 'test/generated/registry.ts'];

function run(args: string[]): string {
  const result = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' } });
  if (result.status !== 0) throw new Error(`${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, 'localhost', () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

/**
 * The same steps as `npm run build:test`: the packages, app workspaces, test registry and assets; on
 * Node also the server bundles. An instance builds like its `build` and `build:node` scripts.
 */
function buildForTests(): void {
  if (INSTANCE) {
    run([HOUSEKEY_BUILD, 'apps']);
    run([HOUSEKEY_BUILD]);
    if (TARGET === 'node') run([HOUSEKEY_BUILD, 'server']);
    return;
  }
  run([join(ROOT, 'scripts/build-packages.mjs')]);
  run([HOUSEKEY_BUILD, 'apps']);
  run([HOUSEKEY_BUILD, ...TEST_BUILD_ARGS]);
  if (TARGET === 'node') {
    run([HOUSEKEY_BUILD, 'server', 'test/server.ts', 'dist/test/server/server.mjs']);
    run([HOUSEKEY_BUILD, 'server', 'test/server-one-app.ts', 'dist/test/server/server-one-app.mjs']);
  }
}

function databaseFile(persistTo: string): string {
  return join(persistTo, 'housekey.db');
}

/** The example service behind the test remote module `hello`; global-setup sets it for every server it starts. */
function helloUrl(): string | undefined {
  return process.env.HK_E2E_HELLO_URL || undefined;
}

/** Starts the example service (examples/services/hello) on `port`, trusting tokens from `housekeyOrigin`. */
export function startHelloService(port: number, housekeyOrigin: string): ChildProcess {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', HELLO_SERVICE], {
    cwd: ROOT,
    env: { ...process.env, HOUSEKEY_ORIGIN: housekeyOrigin, PORT: String(port), MODULE_ID: 'hello' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d: Buffer) => process.env.HK_E2E_DEBUG && process.stdout.write(d));
  child.stderr?.on('data', (d: Buffer) => process.stderr.write(d));
  return child;
}

/** Waits until the example service answers (401 without a token). */
export async function waitForHelloService(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).status === 401) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`the example service did not start at ${url}`);
}

/** Builds, seeds a fresh e2e database and returns the invite links by person name. */
export function buildAndSeed(baseUrl: string): Record<string, string> {
  buildForTests();
  rmSync(PERSIST_DIR, { recursive: true, force: true });
  const out = join(PERSIST_DIR, 'links.json');
  const target = TARGET === 'node' ? ['--database', databaseFile(PERSIST_DIR)] : ['--persist-to', PERSIST_DIR, '--config', TEST_CONFIG];
  run([HOUSEKEY_BUILD, 'seed', join(FRAMEWORK, 'e2e/seed.json'), ...target, '--base-url', baseUrl, '--out', out]);
  const links = JSON.parse(readFileSync(out, 'utf8')) as { name: string; url: string }[];
  return Object.fromEntries(links.map((l) => [l.name, l.url]));
}

/**
 * Starts the server under test on `http://localhost:<port>` with its state in `persistTo`; `oneApp`
 * serves only one app (the notes app here, the instance's own app on an instance).
 */
export async function startServer(port: number, persistTo = PERSIST_DIR, options: { oneApp?: boolean; inspector?: boolean } = {}): Promise<ChildProcess> {
  if (TARGET === 'cloudflare') {
    return startWrangler(port, persistTo, options.inspector ? await freePort() : undefined, options.oneApp ? ONE_APP_CONFIG : TEST_CONFIG);
  }
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', options.oneApp ? NODE_SERVER_ONE_APP : NODE_SERVER], {
    cwd: ROOT,
    env: { ...process.env, HOUSEKEY_INSECURE_LOCAL: '1', PUBLIC_ORIGIN: '', PORT: String(port), DATABASE_PATH: databaseFile(persistTo), LOCALE: 'en', SETUP_CODE: '', ...(INSTANCE ? {} : { PROBE_TOKEN }), ...(helloUrl() ? { HELLO_URL: helloUrl() } : {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d: Buffer) => process.env.HK_E2E_DEBUG && process.stdout.write(d));
  child.stderr?.on('data', (d: Buffer) => process.stderr.write(d));
  return child;
}

function startWrangler(port: number, persistTo: string, inspectorPort: number | undefined, config: string): ChildProcess {
  const inspector = inspectorPort === undefined ? [] : ['--inspector-port', String(inspectorPort)];
  const child = spawn(
    process.execPath,
    [WRANGLER, 'dev', '--config', config, '--port', String(port), '--persist-to', persistTo, ...(INSTANCE ? [] : ['--var', `PROBE_TOKEN:${PROBE_TOKEN}`]), ...(helloUrl() ? ['--var', `HELLO_URL:${helloUrl()}`] : []), ...inspector, '--show-interactive-dev-session=false', '--log-level', 'warn'],
    { cwd: ROOT, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stdout?.on('data', (d: Buffer) => process.env.HK_E2E_DEBUG && process.stdout.write(d));
  child.stderr?.on('data', (d: Buffer) => process.stderr.write(d));
  return child;
}

export async function waitForServer(baseUrl: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/_hk/hk.css`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`the ${TARGET === 'node' ? 'Node server' : 'wrangler dev'} did not start at ${baseUrl}`);
}

/** Stops the server (for wrangler dev also its workerd children). */
export function stopProcessTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGTERM');
}

function withDatabase<T>(persistTo: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(databaseFile(persistTo), { timeout: 10_000 });
  try {
    return use(db);
  } finally {
    db.close();
  }
}

/** Runs SQL against an e2e database while the server is running. */
export function executeSql(sql: string, persistTo = PERSIST_DIR): void {
  if (TARGET === 'node') return withDatabase(persistTo, (db) => db.exec(sql));
  run([WRANGLER, 'd1', 'execute', 'DB', '--local', '--config', TEST_CONFIG, '--persist-to', persistTo, '--command', sql]);
}

/** Runs a query against an e2e database and returns its rows. */
export function querySql<T>(sql: string, persistTo = PERSIST_DIR): T[] {
  if (TARGET === 'node') return withDatabase(persistTo, (db) => db.prepare(sql).all().map((row) => ({ ...row }) as T));
  const out = run([WRANGLER, 'd1', 'execute', 'DB', '--local', '--config', TEST_CONFIG, '--persist-to', persistTo, '--json', '--command', sql]);
  return (JSON.parse(out) as { results: T[] }[])[0]!.results;
}
