# @housekey/testing

Test helpers for Housekey modules: a complete Housekey instance on an in-memory SQLite database, with people, sessions and an admin. Works with any test runner on Node.js 22.19 or later, such as Vitest or `node:test`.

```ts
import { cookieHeader, joinAs, makeCore, ORIGIN } from '@housekey/testing';
import { notes } from '../src/index.ts';

const core = await makeCore({ modules: [notes] });
const alice = await joinAs(core, 'Alice', { permissions: ['notes.write'] });
const response = await core.request('/api/notes', {
  method: 'POST',
  headers: { ...cookieHeader(alice.token), Origin: ORIGIN, 'Content-Type': 'application/json' },
  body: JSON.stringify({ body: 'Milk' }),
});
```

- `makeCore({ modules, secrets, fetch, services, locale, … })` creates the instance, with setup done. Every call empties the database, so use one instance at a time.
- `joinAs(core, name, { permissions, settings })` adds a person and signs them in.
- `makeAdmin(core)` signs in an admin; `adminApi(core, admin, method, path, body)` calls the admin API as the admin page does.
- `core.request(path, init, { clientIp })` sends a request, `core.db` is the database, `core.clock.advance(ms)` moves the time.
- `core.published` lists the live events routes published with `c.publish` (`{ topic, data, to }`). `await core.live.connect(alice)` opens a live socket through the real upgrade checks; `socket.subscribe('notes.changes')`, then read `socket.frames`, or `await socket.waitFor((frame) => …)` for what a module's source sends later. A source runs as in production, with its restarts and its 60-second stop following `core.clock.advance(ms)`, so end the test with `core.live.close()`. `makeCore({ live: false })` models a platform without live updates.
- `callSecretRoute(core, '/api/doorbell/ring', { bearer: value, json })` calls a route guarded by a secret as another system would: no cookie, no `Origin`, and the bearer value only when given. `bearerHeader(value)` is that header for `core.request`.
- `await core.jobs.tick()` runs the once-a-minute tick at `core.clock`'s time, as in production, and resolves with the `module/job` names that ran; move the clock between ticks. `await core.jobs.run(moduleId, jobId)` runs one job at once, due or not, after the module's migrations (as the tick runs them); it rejects without running when a required secret of the module is not set, as the instance would skip it. `makeCore({ timeZone })` sets the `TIMEZONE` variable (UTC otherwise). What jobs publish lands in `core.published`.
- `const phone = await core.push.subscribe(alice)` turns notifications on for Alice's device (nothing leaves the test); `await phone.received()` decrypts what reached it. `core.notified` lists every `notify` call that was sent (not during view-as, not one that threw) with its devices and counts, and `core.push.answer(410)` changes what the push services answer. `makeCore({ pushDeviceLimit: 40 })` lets all calls of one request or job run reach at most 40 devices together, as on Cloudflare.
- Requests that change something need `Origin: ORIGIN`, as from a browser.

The test imports the module's TypeScript source. Vitest runs it as it is; `node --test` (Node 22.19 or later) needs the `.ts` extension in the import, as above, and a `tsconfig.json` with `allowImportingTsExtensions` for the type check.

More in the [module contract](https://github.com/UseHousekey/housekey/blob/main/docs/module-contract.md#testing-a-module).

Part of [Housekey](https://github.com/UseHousekey/housekey), a small self-hosted home for the web apps of your family. All `@housekey/*` packages are released together with one version number; use the same version of each.
