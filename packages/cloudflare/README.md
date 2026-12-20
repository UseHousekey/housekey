# @housekey/cloudflare

Runs Housekey on Cloudflare Workers, with D1 as the database and static assets for the apps.

```ts
import { createWorker } from '@housekey/cloudflare';
import { apps } from './generated/registry';

export default createWorker({ apps, modules: [] });
```

[`@housekey/build`](https://www.npmjs.com/package/@housekey/build) writes `generated/registry.ts` and the static files. For type checking, install `@cloudflare/workers-types` and add it to `types` in your `tsconfig.json`.

Part of [Housekey](https://github.com/UseHousekey/housekey), a small self-hosted home for the web apps of your family. All `@housekey/*` packages are released together with one version number; use the same version of each.
