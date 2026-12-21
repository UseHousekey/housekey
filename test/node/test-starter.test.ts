import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script without type declarations
import { bumpManifest, caretAllows, lockProblems } from '../../scripts/test-starter.mjs';

const allows = caretAllows as (range: string, version: string) => boolean;
const bump = bumpManifest as (manifest: Record<string, unknown>, next: string) => Record<string, unknown>;
const problems = lockProblems as (lock: unknown, registry: string, workspaces: string[]) => string[];

describe('the install test', () => {
  it('reads caret ranges as npm does below and above 1.0', () => {
    expect(allows('^0.1.0', '0.1.0')).toBe(true);
    expect(allows('^0.1.0', '0.1.7')).toBe(true);
    expect(allows('^0.1.2', '0.1.1')).toBe(false);
    expect(allows('^0.1.0', '0.2.0')).toBe(false);
    expect(allows('^0.1.0', '0.2.0-beta.1')).toBe(false);
    expect(allows('^0.0.3', '0.0.4')).toBe(false);
    expect(allows('^1.2.0', '1.9.0')).toBe(true);
    expect(allows('^1.2.0', '2.0.0')).toBe(false);
    expect(allows('0.1.0', '0.1.0')).toBe(false);
  });

  it('moves a repacked package and its exact @housekey references to the next version', () => {
    const manifest = { name: '@housekey/build', version: '0.1.0', dependencies: { '@housekey/core': '0.1.0', esbuild: '0.28.2' }, peerDependencies: { wrangler: '>=4' } };
    expect(bump(manifest, '0.1.1')).toEqual({ name: '@housekey/build', version: '0.1.1', dependencies: { '@housekey/core': '0.1.1', esbuild: '0.28.2' }, peerDependencies: { wrangler: '>=4' } });
  });

  it('finds lock entries that do not come from the registry', () => {
    const registry = 'http://127.0.0.1:4873/';
    const lock = {
      packages: {
        '': { name: 'site' },
        'apps/notes': { name: 'notes-app' },
        'node_modules/notes-app': { resolved: 'apps/notes', link: true },
        'node_modules/@housekey/core': { resolved: `${registry}@housekey/core/-/core-0.1.0.tgz` },
        'node_modules/esbuild': { resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.28.2.tgz' },
        'node_modules/@housekey/node': { resolved: 'https://registry.npmjs.org/@housekey/node/-/node-0.1.0.tgz' },
        'node_modules/@housekey/client': { resolved: '../housekey/packages/client', link: true },
        '../housekey/packages/client': { name: '@housekey/client' },
        'node_modules/local': { resolved: 'file:../local.tgz' },
      },
    };
    expect(problems(lock, registry, ['apps/notes'])).toEqual([
      'node_modules/@housekey/node is resolved from https://registry.npmjs.org/@housekey/node/-/node-0.1.0.tgz, not the test registry',
      'node_modules/@housekey/client links to ../housekey/packages/client',
      '../housekey/packages/client is a local package',
      'node_modules/local is resolved from file:../local.tgz',
    ]);
  });
});
