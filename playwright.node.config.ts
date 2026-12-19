import { defineConfig } from '@playwright/test';
import base from './playwright.config';

// The same end-to-end tests against the Node server instead of wrangler dev (see e2e/server.ts).
process.env.HK_E2E_TARGET = 'node';

export default defineConfig({ ...base, projects: [{ name: 'chromium-node', use: { browserName: 'chromium' } }] });
