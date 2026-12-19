import { startNodeServer } from '@housekey/node';
import { notes } from '@housekey/example-notes-module';
import { apps } from './generated/registry';

// Keep the module list the same as in src/worker.ts. The notes module is an example; replace or extend it.
await startNodeServer({ apps, modules: [notes] });
