import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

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
        plugins: [cloudflareTest({ wrangler: { configPath: './wrangler.jsonc' } })],
        test: {
          name: 'workers',
          include: ['packages/core/test/**/*.test.ts', 'packages/cloudflare/test/**/*.test.ts', 'test/workers/**/*.test.ts'],
        },
      },
    ],
  },
});
