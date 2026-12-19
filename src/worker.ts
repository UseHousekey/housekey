import { createWorker } from '@housekey/cloudflare';
import { apps } from './generated/registry';

export default createWorker({ apps });
