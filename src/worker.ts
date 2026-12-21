import { createWorker } from '@housekey/cloudflare';
import { apps } from './generated/registry';
import { modules } from './modules';

export default createWorker({ apps, modules });
export { HousekeyLive } from '@housekey/cloudflare';
