import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  globalSetup: './e2e/global-setup.ts',
  // Tests share one wrangler dev instance and its database.
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  reporter: [['list']],
  // Against an owner's instance (npm run test:starter) only the tests that need nothing beyond the starter run.
  grep: process.env.HK_E2E_INSTANCE ? /@instance/ : undefined,
  use: {
    ...devices['Desktop Chrome'],
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
