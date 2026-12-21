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

[`@housekey/build`](https://www.npmjs.com/package/@housekey/build) writes `generated/registry.ts` and the static files. For type checking, install `@cloudflare/workers-types` and add it to `types` in your `tsconfig.json`.

Part of [Housekey](https://github.com/UseHousekey/housekey), a small self-hosted home for the web apps of your family. All `@housekey/*` packages are released together with one version number; use the same version of each.
