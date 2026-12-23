import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

const file = (path: string) => join(import.meta.dirname, path);

// Tests run on the packages' sources, so watch mode picks up a change without rebuilding them. What
// the packages publish is covered by the pack test and the end-to-end tests, which use the built files.
// `#database` is where @housekey/testing gets its database: the same core and module tests run once per adapter.
const sources = (database: string) => [
  { find: /^@housekey\/(core|cloudflare|node|testing)$/, replacement: file('packages/$1/src/index.ts') },
  { find: /^@housekey\/core\/(internal|shared|drizzle|drivers)$/, replacement: file('packages/core/src/$1.ts') },
  { find: /^@housekey\/core\/drizzle\/sqlite-core$/, replacement: file('packages/core/src/drizzle-sqlite-core.ts') },
  { find: /^@housekey\/core\/i18n$/, replacement: file('packages/core/src/i18n/index.ts') },
  { find: /^#database$/, replacement: file(database) },
];
const onSqlite = { alias: sources('packages/testing/src/database.ts') };
const portableTests = ['packages/core/test/**/*.test.ts', 'examples/modules/*/test/**/*.test.ts'];

export default defineConfig({
  test: {
    projects: [
      {
        resolve: onSqlite,
        test: {
          name: 'node',
          environment: 'node',
          include: ['test/node/**/*.test.ts', 'packages/{build,client,create,node,testing}/test/**/*.test.ts', 'examples/services/*/test/**/*.test.ts'],
        },
      },
      {
        // test/wrangler.jsonc must equal the deploy configuration, so the test module's secret is set here.
        plugins: [cloudflareTest({ wrangler: { configPath: './test/wrangler.jsonc' }, miniflare: { bindings: { PROBE_TOKEN: 'probe-token-for-tests' } } })],
        resolve: { alias: sources('test/support/db-d1.ts') },
        test: {
          name: 'workers',
          setupFiles: ['./test/support/workers-setup.ts'],
          include: [...portableTests, 'packages/cloudflare/test/**/*.test.ts', 'test/workers/**/*.test.ts'],
        },
      },
      {
        resolve: onSqlite,
        test: {
          name: 'core-node',
          environment: 'node',
          include: portableTests,
        },
      },
    ],
  },
});
