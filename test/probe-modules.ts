// Test-only modules loaded by test/worker.ts and test/server.ts: they show what the framework hands a
// module (its client IP and its own secrets) and how a module with a missing secret answers.
import type { HousekeyModule } from '@housekey/core';

/** Its secret `PROBE_TOKEN` is set in every test environment. */
export const probe: HousekeyModule = {
  id: 'probe',
  name: 'Probe',
  permissions: [],
  migrations: [],
  secrets: [{ id: 'PROBE_TOKEN', description: { en: 'Any value; the tests set it.', nl: 'Een willekeurige waarde; de tests stellen die in.' } }],
  routes(r) {
    r.get('/', { permission: 'signed-in' }, (c) => c.json({ clientIp: c.clientIp, secrets: Object.keys(c.secrets) }));
    r.get('/fail', { permission: 'signed-in' }, (c) => {
      throw new Error(`the other service refused ${c.secrets.PROBE_TOKEN}`);
    });
  },
};

/** Its secret `UNCONFIGURED_TOKEN` is never set, so its routes answer 503. */
export const unconfigured: HousekeyModule = {
  id: 'unconfigured',
  permissions: [],
  migrations: [],
  secrets: [{ id: 'UNCONFIGURED_TOKEN', description: 'Never set in the tests.' }],
  routes(r) {
    r.get('/', { permission: 'signed-in' }, (c) => c.json({ ok: true }));
  },
};
