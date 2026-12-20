import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findPlatformImports } from '../../packages/build/src/portability';

const root = join(import.meta.dirname, '../..');

describe('portability', () => {
  it('has no Cloudflare or Node imports in any source file of the core', async () => {
    const entries = readdirSync(join(root, 'packages/core/src'), { recursive: true, encoding: 'utf8' })
      // The adapters' database drivers, which the core passes on from its copy of Drizzle and never loads itself.
      .filter((file) => file.endsWith('.ts') && file !== 'drivers.ts')
      .map((file) => `packages/core/src/${file}`);
    expect(entries.length).toBeGreaterThan(10);
    expect(await findPlatformImports({ root, entries })).toEqual({ platform: [], internal: [], problems: [] });
  });

  it('has none in the example modules', async () => {
    const entries = readdirSync(join(root, 'examples/modules')).map((name) => `examples/modules/${name}/src/index.ts`);
    expect(entries.length).toBeGreaterThan(0);
    expect(await findPlatformImports({ root, entries })).toEqual({ platform: [], internal: [], problems: [] });
  });
});
