// Worker used by the framework's own tests and end-to-end runs, so they never depend on what an
// instance lists in src/worker.ts and housekey.apps.json.
import { createWorker } from '@housekey/cloudflare';
import { notes } from '@housekey/example-notes-module';
import { apps } from './generated/registry';
import { hello, probe, unconfigured } from './probe-modules';
import { pushStandIn } from './push-stand-in';

export default createWorker({ apps, modules: [notes, probe, unconfigured, hello], ...pushStandIn });
export { HousekeyLive } from '@housekey/cloudflare';
