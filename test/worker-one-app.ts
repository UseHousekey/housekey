// Worker for the end-to-end test of an instance with a single app: the test build's notes app only,
// so the framework's one-app behaviour (no assignment, no app picker) runs in a real browser.
import { createWorker } from '@housekey/cloudflare';
import { notes } from '@housekey/example-notes-module';
import { apps } from './generated/registry';

export default createWorker({ apps: apps.filter((app) => app.id === 'notes'), modules: [notes] });
export { HousekeyLive } from '@housekey/cloudflare';
