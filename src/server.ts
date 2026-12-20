import { startNodeServer } from '@housekey/node';
import { apps } from './generated/registry';
import { modules } from './modules';

await startNodeServer({ apps, modules });
