import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

// Module tests import the in-repo test helpers by this name, wherever the module folder lives.
const testSupport = { '@housekey/test-support': join(import.meta.dirname, 'test/support/module-testing.ts') };

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'node',
          environment: 'node',
          include: ['test/node/**/*.test.ts', 'packages/build/test/**/*.test.ts', 'packages/client/test/**/*.test.ts'],
        },
      },
      {
        plugins: [cloudflareTest({ wrangler: { configPath: './test/wrangler.jsonc' } })],
        resolve: { alias: testSupport },
        test: {
          name: 'workers',
          include: ['packages/core/test/**/*.test.ts', 'packages/cloudflare/test/**/*.test.ts', 'examples/modules/*/test/**/*.test.ts', 'modules/*/test/**/*.test.ts', 'test/workers/**/*.test.ts'],
        },
      },
    ],
  },
});
