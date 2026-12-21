# @housekey/cloudflare

Runs Housekey on Cloudflare Workers, with D1 as the database and static assets for the apps.

```ts
import { createWorker } from '@housekey/cloudflare';
import { apps } from './generated/registry';

export default createWorker({ apps, modules: [] });
export { HousekeyLive } from '@housekey/cloudflare';
```

`HousekeyLive` is the Durable Object that carries live updates. Bind it in `wrangler.jsonc`; it stores nothing, and an unused object costs nothing:

```jsonc
"durable_objects": { "bindings": [{ "name": "HK_LIVE", "class_name": "HousekeyLive" }] },
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["HousekeyLive"] }]
```

Without the binding the Worker still runs, with live updates off.

Notifications from modules (`notify`) go out from the Worker, its `scheduled` handler or the object. A free Worker invocation may make 50 outgoing requests, shared with the module's own `fetch` calls, so all `notify` calls of one request or one tick reach at most 40 devices together, and each call of a live source in the object at most 40.

Module jobs run from a cron trigger that calls the Worker's `scheduled` handler once a minute. It returns at once when no module has a job, without building the core, and uses one of the five cron triggers of a Cloudflare account:

```jsonc
"triggers": { "crons": ["* * * * *"] }
```

Each tick runs at the time of its cron event (`scheduledTime`), and all jobs due that minute share the invocation's CPU time. Under `wrangler dev` the trigger doesn't fire by itself; start a tick with `curl http://localhost:8787/cdn-cgi/local/scheduled`. Daily jobs use the time zone stored at setup, or the `TIMEZONE` variable (such as `Europe/Amsterdam`) when it is set.

[`@housekey/build`](https://www.npmjs.com/package/@housekey/build) writes `generated/registry.ts` and the static files. For type checking, install `@cloudflare/workers-types` and add it to `types` in your `tsconfig.json`.

Part of [Housekey](https://github.com/UseHousekey/housekey), a small self-hosted home for the web apps of your family. All `@housekey/*` packages are released together with one version number; use the same version of each.
