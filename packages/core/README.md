# @housekey/core

The portable core of Housekey: sign-in by invite, people, roles and permissions, the admin API and the module interface. It uses only web-standard APIs; [`@housekey/cloudflare`](https://www.npmjs.com/package/@housekey/cloudflare) and [`@housekey/node`](https://www.npmjs.com/package/@housekey/node) connect it to a platform.

Module authors import the types, `defineModule`, `remoteModule` and `isLocalAddress` from here:

```ts
import { defineModule } from '@housekey/core';
```

The [module contract](https://github.com/UseHousekey/housekey/blob/main/docs/module-contract.md) describes the interface.

Modules import Drizzle through `@housekey/core/drizzle` and `@housekey/core/drizzle/sqlite-core`, so they use the core's own copy. Those and the main entry point are the public API. `@housekey/core/internal`, `/drivers`, `/i18n`, `/shared` and `/assets` exist for the other Housekey packages and may change in any release.

Part of [Housekey](https://github.com/UseHousekey/housekey), a small self-hosted home for the web apps of your family. All `@housekey/*` packages are released together with one version number; use the same version of each.
