// Node server used by the framework's end-to-end runs on Node: the same apps and modules as test/worker.ts.
import { startNodeServer } from '@housekey/node';
import { notes } from '@housekey/example-notes-module';
import { apps } from './generated/registry';
import { hello, probe, unconfigured } from './probe-modules';
import { pushStandIn } from './push-stand-in';

await startNodeServer({ apps, modules: [notes, probe, unconfigured, hello], ...pushStandIn });
