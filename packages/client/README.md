# @housekey/client

Browser toolkit for Housekey apps: who is signed in, what they may do, and calls to module APIs.

```ts
import { api, can, me, onAppChange } from '@housekey/client';

onAppChange();
const { person } = await me();
if (can('notes.read')) console.log(person.name, await api('notes'));
```

Every Housekey instance also serves the toolkit at `/_hk/client.js`, for apps without a bundler. `client.d.ts` in this package has the types for that address. The [app contract](https://github.com/UseHousekey/housekey/blob/main/docs/app-contract.md) describes both ways.

Part of [Housekey](https://github.com/UseHousekey/housekey), a small self-hosted home for the web apps of your family. All `@housekey/*` packages are released together with one version number; use the same version of each.
