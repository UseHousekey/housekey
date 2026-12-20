import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

// Module tests import the in-repo test helpers by this name, wherever the module folder lives.
const testSupport = { '@housekey/test-support': join(import.meta.dirname, 'test/support/module-testing.ts') };
// The same core and module tests run once per adapter; only the database behind the helpers differs.
const testDb = (file: string) => ({ '@housekey/test-db': join(import.meta.dirname, 'test/support', file) });
const portableTests = ['packages/core/test/**/*.test.ts', 'examples/modules/*/test/**/*.test.ts', 'modules/*/test/**/*.test.ts'];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'node',
          environment: 'node',
          include: ['test/node/**/*.test.ts', 'packages/build/test/**/*.test.ts', 'packages/client/test/**/*.test.ts', 'packages/node/test/**/*.test.ts', 'examples/services/*/test/**/*.test.ts'],
        },
      },
      {
        // test/wrangler.jsonc must equal the deploy configuration, so the test module's secret is set here.
        plugins: [cloudflareTest({ wrangler: { configPath: './test/wrangler.jsonc' }, miniflare: { bindings: { PROBE_TOKEN: 'probe-token-for-tests' } } })],
        resolve: { alias: { ...testSupport, ...testDb('db-d1.ts') } },
        test: {
          name: 'workers',
          include: [...portableTests, 'packages/cloudflare/test/**/*.test.ts', 'test/workers/**/*.test.ts'],
        },
      },
      {
        resolve: { alias: { ...testSupport, ...testDb('db-node.ts') } },
        test: {
          name: 'core-node',
          environment: 'node',
          include: portableTests,
        },
      },
    ],
  },
});
