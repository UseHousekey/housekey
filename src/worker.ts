import { createWorker } from '@housekey/cloudflare';
import { notes } from '@housekey/example-notes-module';
import { apps } from './generated/registry';

// The notes module is an example; replace or extend the list with your own modules.
export default createWorker({ apps, modules: [notes] });
