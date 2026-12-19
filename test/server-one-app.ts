// Node server for the end-to-end test of an instance with a single app, like test/worker-one-app.ts.
import { startNodeServer } from '@housekey/node';
import { notes } from '@housekey/example-notes-module';
import { apps } from './generated/registry';

await startNodeServer({ apps: apps.filter((app) => app.id === 'notes'), modules: [notes] });
