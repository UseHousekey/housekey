import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

export const ROOT = join(import.meta.dirname, '..');
export const PERSIST_DIR = join(ROOT, '.wrangler/e2e');
export const ADMIN_PERSIST_DIR = join(ROOT, '.wrangler/e2e-admin');
export const ONE_APP_PERSIST_DIR = join(ROOT, '.wrangler/e2e-one-app');
const WRANGLER = join(ROOT, 'node_modules/wrangler/bin/wrangler.js');
const VITE = join(ROOT, 'node_modules/vite/bin/vite.js');
export const TEST_CONFIG = join(ROOT, 'test/wrangler.jsonc');
/** Same as the test configuration, but the Worker serves only the notes app. */
export const ONE_APP_CONFIG = join(ROOT, 'test/wrangler.one-app.jsonc');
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

/** The same steps as `npm run build:test`: admin section, app workspaces, test registry and assets. */
function buildForTests(): void {
  run([VITE, 'build', join(ROOT, 'packages/admin-ui'), '--logLevel', 'warn']);
  run([join(ROOT, 'scripts/build-apps.mjs')]);
  run([join(ROOT, 'packages/build/bin/housekey-build.mjs'), ...TEST_BUILD_ARGS]);
}

/** Builds, seeds a fresh e2e database and returns the invite links by person name. */
export function buildAndSeed(baseUrl: string): Record<string, string> {
  buildForTests();
  rmSync(PERSIST_DIR, { recursive: true, force: true });
  const out = join(PERSIST_DIR, 'links.json');
  run([join(ROOT, 'scripts/seed-local.mjs'), join(ROOT, 'e2e/seed.json'), '--persist-to', PERSIST_DIR, '--config', TEST_CONFIG, '--base-url', baseUrl, '--out', out]);
  const links = JSON.parse(readFileSync(out, 'utf8')) as { name: string; url: string }[];
  return Object.fromEntries(links.map((l) => [l.name, l.url]));
}

export function startWrangler(port: number, persistTo = PERSIST_DIR, inspectorPort?: number, config = TEST_CONFIG): ChildProcess {
  const inspector = inspectorPort === undefined ? [] : ['--inspector-port', String(inspectorPort)];
  const child = spawn(
    process.execPath,
    [WRANGLER, 'dev', '--config', config, '--port', String(port), '--persist-to', persistTo, ...inspector, '--show-interactive-dev-session=false', '--log-level', 'warn'],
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
  throw new Error(`wrangler dev did not start at ${baseUrl}`);
}

/** Stops wrangler dev and its workerd children. */
export function stopProcessTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGTERM');
}

/** Runs SQL against an e2e database while wrangler dev is running. */
export function executeSql(sql: string, persistTo = PERSIST_DIR): void {
  run([WRANGLER, 'd1', 'execute', 'DB', '--local', '--config', TEST_CONFIG, '--persist-to', persistTo, '--command', sql]);
}

/** Runs a query against an e2e database and returns its rows. */
export function querySql<T>(sql: string, persistTo = PERSIST_DIR): T[] {
  const out = run([WRANGLER, 'd1', 'execute', 'DB', '--local', '--config', TEST_CONFIG, '--persist-to', persistTo, '--json', '--command', sql]);
  return (JSON.parse(out) as { results: T[] }[])[0]!.results;
}
