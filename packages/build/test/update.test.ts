import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { housekeyNames, updateHousekey, workspaceRanges, type NpmResult } from '../src/update';
import { checkWorkerFirst } from '../src/worker-first';
import { WORKER_FIRST_PATHS } from '@housekey/core/internal';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'housekey update-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(rel: string, content: unknown): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}

const NAMES = ['@housekey/build', '@housekey/client', '@housekey/core', '@housekey/testing'];

function instance(version: string) {
  write('package.json', {
    workspaces: ['apps/*', 'modules/*'],
    dependencies: { '@housekey/core': '^0.1.0', '@housekey/client': '^0.1.0', other: '1.0.0' },
    devDependencies: { '@housekey/build': '^0.1.0', '@housekey/testing': '^0.1.0' },
  });
  write('package-lock.json', { lockfileVersion: 3, version });
  write('apps/notes/package.json', { name: 'notes-app', dependencies: { '@housekey/client': '*' } });
  write('modules/notes/package.json', { name: 'notes-module', peerDependencies: { '@housekey/core': '*' } });
  install(version);
}

function install(version: string) {
  for (const name of NAMES) write(`node_modules/${name}/package.json`, { name, version });
}

/** A fake npm: `view` answers with `newest`, `update` installs `withinRange`, `install x@v` installs v. */
function fakeNpm(newest: string | null, withinRange: string, fail: string[] = []) {
  const calls: string[][] = [];
  const npm = (args: string[]): NpmResult => {
    calls.push(args);
    const [command] = args;
    const reinstall = command === 'install' && args.length === 3;
    if (fail.includes(reinstall ? 'reinstall' : command!)) return { status: 1, stdout: '', stderr: 'npm ERR! code ERESOLVE' };
    if (command === 'view') return newest ? { status: 0, stdout: `${newest}\n`, stderr: '' } : { status: 1, stdout: '', stderr: 'npm ERR! code ENOTFOUND' };
    if (command === 'update') {
      install(withinRange);
      write('package-lock.json', { lockfileVersion: 3, version: withinRange });
    }
    if (command === 'install' && args.some((a) => a.startsWith('@housekey/'))) {
      const version = args.find((a) => a.startsWith('@housekey/'))!.split('@')[2]!;
      install(version);
      write('package.json', { ...JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')), changed: version });
      write('package-lock.json', { lockfileVersion: 3, version });
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  return { npm, calls };
}

function run(options: { latest?: boolean; npm: (args: string[]) => NpmResult; checkModules?: () => boolean }) {
  const messages: string[] = [];
  const warnings: string[] = [];
  updateHousekey({ root, info: (m) => messages.push(m), warn: (m) => warnings.push(m), checkModules: () => true, ...options });
  return { messages, warnings };
}

const lockVersion = () => (JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as { version: string }).version;

describe('update-housekey', () => {
  it('names exactly the @housekey packages of the root package.json', () => {
    expect(housekeyNames({ dependencies: { '@housekey/core': '^0.1.0', vite: '1' }, devDependencies: { '@housekey/build': '^0.1.0' } })).toEqual(['@housekey/build', '@housekey/core']);
    expect(housekeyNames({})).toEqual([]);
  });

  it('updates within the ranges by default, naming every package, and points to a newer breaking version', () => {
    instance('0.1.0');
    const { npm, calls } = fakeNpm('0.2.0', '0.1.1');
    const { messages, warnings } = run({ npm });
    expect(calls).toContainEqual(['update', '--no-audit', '--no-fund', ...NAMES]);
    expect(calls[0]).toEqual(['view', '@housekey/core', 'version', '--fetch-retries=1']);
    expect(warnings).toEqual([]);
    expect(messages.join('\n')).toContain('Housekey updated from 0.1.0 to 0.1.1');
    expect(messages.join('\n')).toContain('Housekey 0.2.0 is available');
    expect(messages.join('\n')).toContain('npm run update-housekey -- --latest');
    expect(lockVersion()).toBe('0.1.1');
  });

  it('says when it is already up to date', () => {
    instance('0.1.1');
    const { messages } = run({ npm: fakeNpm('0.1.1', '0.1.1').npm });
    expect(messages).toEqual(['npm update --no-audit --no-fund ' + NAMES.join(' '), 'Housekey is at 0.1.1, the newest version']);
  });

  it('takes the newest version with --latest, as an exact version in one npm install', () => {
    instance('0.1.1');
    const { npm, calls } = fakeNpm('0.2.0', '0.1.1');
    const { messages } = run({ npm, latest: true });
    expect(calls).toContainEqual(['install', '--no-audit', '--no-fund', ...NAMES.map((n) => `${n}@0.2.0`)]);
    expect(messages.join('\n')).toContain('Housekey updated from 0.1.1 to 0.2.0');
    expect(messages.join('\n')).not.toContain('is available');
  });

  it('gives a module from another publisher its own newest release with --latest, and names it when npm fails', () => {
    instance('0.1.1');
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    write('package.json', { ...manifest, dependencies: { ...manifest.dependencies, '@housekey/weather': '^0.4.0' } });
    const { npm, calls } = fakeNpm('0.2.0', '0.1.1');
    run({ npm, latest: true });
    expect(calls).toContainEqual(['install', '--no-audit', '--no-fund', ...NAMES.map((n) => `${n}@0.2.0`), '@housekey/weather@latest']);
    expect(() => run({ npm: fakeNpm('0.3.0', '0.2.0', ['install']).npm, latest: true })).toThrow(
      /a module \(@housekey\/weather\) doesn't support Housekey 0\.3\.0 yet; see its changelog/,
    );
  });

  it('installs nothing with --latest when the newest version is already there, also a newer prerelease', () => {
    instance('0.3.0-beta.1');
    const { npm, calls } = fakeNpm('0.2.0', '0.3.0-beta.1');
    expect(run({ npm, latest: true }).messages).toEqual(['Housekey is at 0.3.0-beta.1, the newest version']);
    expect(calls.map((c) => c[0])).toEqual(['view']);
  });

  it('calls a newer version a pinned one, not a breaking one, when it is within the caret range', () => {
    instance('0.1.0');
    const { messages } = run({ npm: fakeNpm('0.1.2', '0.1.0').npm });
    expect(messages.join('\n')).toContain('Housekey 0.1.2 is available; your package.json pins an older version');
    expect(messages.join('\n')).not.toContain('What you need to do');
  });

  it('puts package.json and the lock file back when a module does not fit the new version', () => {
    instance('0.1.1');
    const manifest = readFileSync(join(root, 'package.json'), 'utf8');
    const { npm, calls } = fakeNpm('0.2.0', '0.1.1');
    expect(() => run({ npm, latest: true, checkModules: () => false })).toThrow(/update was undone, because a module doesn't fit Housekey 0.2.0 \(see above\); package.json and package-lock.json are as they were$/);
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(manifest);
    expect(lockVersion()).toBe('0.1.1');
    expect(calls.at(-1)).toEqual(['install', '--no-audit', '--no-fund']);
  });

  it('puts the files back when npm fails, and says so when the reinstall fails too', () => {
    instance('0.1.0');
    expect(() => run({ npm: fakeNpm('0.1.1', '0.1.1', ['update']).npm })).toThrow('npm could not update the Housekey packages (see above); package.json and package-lock.json are as they were');
    expect(lockVersion()).toBe('0.1.0');
    expect(() => run({ npm: fakeNpm('0.1.1', '0.1.1', ['update', 'reinstall']).npm })).toThrow('package.json and package-lock.json are restored, but node_modules is not; run npm ci');
  });

  it('refuses to start without a lock file, before running npm', () => {
    instance('0.1.0');
    rmSync(join(root, 'package-lock.json'));
    const { npm, calls } = fakeNpm('0.1.1', '0.1.1');
    expect(() => run({ npm })).toThrow('update-housekey needs package-lock.json, so a failed update can be undone exactly. Run npm install, commit package-lock.json, then run this again.');
    expect(calls).toEqual([]);
    expect(existsSync(join(root, 'package-lock.json'))).toBe(false);
  });

  it('changes nothing when the registry cannot be reached', () => {
    instance('0.1.0');
    const { npm, calls } = fakeNpm(null, '0.1.1');
    expect(() => run({ npm })).toThrow('cannot reach the npm registry (npm ERR! code ENOTFOUND); nothing was changed');
    expect(calls.map((c) => c[0])).toEqual(['view']);
    expect(lockVersion()).toBe('0.1.0');
  });

  it('refuses an instance without @housekey packages and warns about ranges in workspaces', () => {
    write('package.json', { dependencies: { vite: '1.0.0' } });
    expect(() => run({ npm: fakeNpm('0.1.0', '0.1.0').npm })).toThrow('lists no @housekey packages');
    instance('0.1.0');
    write('modules/notes/package.json', { name: 'notes-module', peerDependencies: { '@housekey/core': '^0.1.0' } });
    expect(workspaceRanges(root)).toEqual(['modules/notes/package.json lists @housekey/core "^0.1.0"; use "*" there, so the version comes from the root package.json']);
  });
});

describe('run_worker_first check', () => {
  const config = (assets: unknown) => `{\n  // comment\n  "name": "housekey",\n  "assets": ${JSON.stringify(assets)},\n}\n`;

  it('passes when every path is listed, or the Worker runs first for everything', () => {
    write('wrangler.jsonc', config({ run_worker_first: [...WORKER_FIRST_PATHS, '/extra'] }));
    expect(() => checkWorkerFirst(root)).not.toThrow();
    write('wrangler.jsonc', config({ run_worker_first: true }));
    expect(() => checkWorkerFirst(root)).not.toThrow();
  });

  it('names the missing paths and the full list', () => {
    write('wrangler.jsonc', config({ run_worker_first: WORKER_FIRST_PATHS.filter((p) => p !== '/admin/*' && p !== '/pair') }));
    expect(() => checkWorkerFirst(root)).toThrow(/run_worker_first" must list every path Housekey handles itself, but "\/pair", "\/admin\/\*" are missing/);
    write('other.jsonc', config({}));
    expect(() => checkWorkerFirst(root, join(root, 'other.jsonc'))).toThrow(/other.jsonc: .*are missing[\s\S]*"run_worker_first": \["\/"/);
  });

  it('accepts wildcards that cover the paths and refuses exclusions that reach them', () => {
    write('wrangler.jsonc', config({ run_worker_first: ['/*'] }));
    expect(() => checkWorkerFirst(root)).not.toThrow();
    write('wrangler.jsonc', config({ run_worker_first: ['/', '/join/*', '/pair', '/setup', '/api*', '/admin', '/admin/*', '/manifest/*'] }));
    expect(() => checkWorkerFirst(root)).not.toThrow();
    write('wrangler.jsonc', config({ run_worker_first: ['/', '/join/*', '/pair', '/setup', '/api/*', '/admin/*', '/manifest/*'] }));
    expect(() => checkWorkerFirst(root)).toThrow(/but "\/admin" is missing/);
    write('wrangler.jsonc', config({ run_worker_first: [...WORKER_FIRST_PATHS, '!/static/*'] }));
    expect(() => checkWorkerFirst(root)).not.toThrow();
    for (const excluded of ['!/admin/*', '!/admin/app.js', '!/a*', '!/']) {
      write('wrangler.jsonc', config({ run_worker_first: [...WORKER_FIRST_PATHS, excluded] }));
      expect(() => checkWorkerFirst(root), excluded).toThrow(`excludes "${excluded}", which would let Cloudflare serve Housekey's paths as plain files`);
    }
  });

  it('only warns for TOML and stops without a configuration', () => {
    expect(() => checkWorkerFirst(root)).toThrow('no wrangler.jsonc found');
    write('wrangler.toml', 'name = "housekey"\n');
    const warnings: string[] = [];
    checkWorkerFirst(root, undefined, (m) => warnings.push(m));
    expect(warnings).toEqual([expect.stringContaining('cannot check assets.run_worker_first in a TOML file')]);
  });
});
