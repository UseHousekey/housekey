import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script without type declarations
import { compareStarter, FILES } from '../../scripts/check-starter.mjs';

const root = join(import.meta.dirname, '../..');
const compare = compareStarter as (frameworkRoot: string, starterRoot: string) => string[];

let starter: string;

/** A starter as the real one looks: the same configuration and entry files, with Windows line endings. */
function makeStarter(): void {
  for (const file of FILES as string[]) {
    mkdirSync(dirname(join(starter, file)), { recursive: true });
    writeFileSync(join(starter, file), readFileSync(join(root, file), 'utf8').replace(/\r?\n/g, '\r\n'));
  }
  mkdirSync(join(starter, 'src'), { recursive: true });
  writeFileSync(join(starter, 'src/modules.ts'), "import { house } from 'house-module';\nexport const modules = [house];\n");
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
  it("accepts line endings and the starter's own src/modules.ts", () => {
    makeStarter();
    expect(compare(root, starter)).toEqual([]);
  });

  it('reports changed and missing files and a starter package.json that lost what it must keep', () => {
    makeStarter();
    rmSync(join(starter, '.dev.vars.example'));
    writeFileSync(join(starter, 'src/server.ts'), readFileSync(join(starter, 'src/server.ts'), 'utf8').replace('modules }', 'modules: [] }'));
    writeFileSync(join(starter, 'package.json'), JSON.stringify({ ...starterManifest(), engines: { node: '>=20' }, scripts: { build: 'housekey-build', test: 'vitest run' }, cloudflare: {} }));
    expect(compare(root, starter)).toEqual([
      '.dev.vars.example: missing in the starter',
      "src/server.ts: differs from this repository's",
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
