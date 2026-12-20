import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script without type declarations
import { compareStarter, PAIRS } from '../../scripts/check-starter.mjs';

const root = join(import.meta.dirname, '../..');
const compare = compareStarter as (frameworkRoot: string, starterRoot: string) => string[];

let starter: string;

/** A starter as the real one looks: the same files, with the owner's package names and a shallower tsconfig. */
function makeStarter(): void {
  for (const [ours, theirs] of PAIRS as [string, string][]) {
    cpSync(join(root, ours), join(starter, theirs), { recursive: true, filter: (path) => !/[\\/](node_modules|dist)$/.test(path) });
  }
  for (const [folder, name] of [['apps/notes', 'notes-app'], ['modules/notes', 'notes-module']] as const) {
    const file = join(starter, folder, 'package.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), name, description: 'Mine.' }, null, 2));
    const tsconfig = join(starter, folder, 'tsconfig.json');
    writeFileSync(tsconfig, readFileSync(tsconfig, 'utf8').replace(/"extends": "[^"]*"/, '"extends": "../../tsconfig.json"').replace(/\n/g, '\r\n'));
  }
  const modules = join(starter, 'src/modules.ts');
  writeFileSync(modules, readFileSync(modules, 'utf8').replace('@housekey/example-notes-module', 'notes-module'));
  writeFileSync(join(starter, 'package.json'), JSON.stringify(starterManifest()));
}

function starterManifest() {
  const description = 'Use a random code of 16 or more characters. Codes shorter than 12 characters are ignored.';
  const scripts = { build: 'housekey-build apps && housekey-build && housekey-build check-size', dev: 'npm run build && wrangler dev', deploy: 'npm run build && wrangler deploy', test: 'vitest run --passWithNoTests' };
  const { engines } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { engines: unknown };
  return { engines, scripts, cloudflare: { bindings: { SETUP_CODE: { description } } } };
}

beforeEach(() => {
  starter = mkdtempSync(join(tmpdir(), 'housekey-starter-'));
});
afterEach(() => rmSync(starter, { recursive: true, force: true }));

describe('starter drift check', () => {
  it('accepts the intended differences: package names, descriptions, tsconfig extends and line endings', () => {
    makeStarter();
    expect(compare(root, starter)).toEqual([]);
  });

  it('reports changed, missing and extra files and a starter package.json that lost what it must keep', () => {
    makeStarter();
    writeFileSync(join(starter, 'modules/notes/src/index.ts'), '// changed\n');
    rmSync(join(starter, 'apps/notes/public/icon-512.png'));
    writeFileSync(join(starter, 'modules/notes/src/extra.ts'), '');
    const file = join(starter, 'apps/notes/package.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), private: false }));
    writeFileSync(join(starter, 'src/server.ts'), readFileSync(join(starter, 'src/server.ts'), 'utf8').replace('modules }', 'modules: [] }'));
    writeFileSync(join(starter, 'package.json'), JSON.stringify({ ...starterManifest(), engines: { node: '>=20' }, scripts: { build: 'housekey-build', test: 'vitest run' }, cloudflare: {} }));
    expect(compare(root, starter)).toEqual([
      'apps/notes/package.json: differs from examples/apps/notes/package.json',
      'apps/notes/public/icon-512.png: missing in the starter',
      'modules/notes/src/extra.ts: only in the starter (not in examples/modules/notes)',
      'modules/notes/src/index.ts: differs from examples/modules/notes/src/index.ts',
      'src/server.ts: differs from src/server.ts',
      'package.json: cloudflare.bindings.SETUP_CODE.description must tell the Deploy to Cloudflare form what .dev.vars.example says about SETUP_CODE',
      'package.json: scripts.build must end with housekey-build check-size',
      'package.json: scripts.dev must start with npm run build &&',
      'package.json: scripts.deploy must start with npm run build &&',
      'package.json: scripts.test must pass with no test files (--passWithNoTests)',
      'package.json: engines.node must be >=22.19.0',
    ]);
  });

  // Runs only when a starter checkout is named, so contributors without one never see it fail.
  it.skipIf(!process.env.HOUSEKEY_STARTER)('matches the starter checkout in HOUSEKEY_STARTER', () => {
    expect(compare(root, process.env.HOUSEKEY_STARTER!)).toEqual([]);
  });
});
