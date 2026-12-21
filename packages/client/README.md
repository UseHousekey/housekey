# @housekey/client

Browser toolkit for Housekey apps: who is signed in, what they may do, calls to module APIs and live updates.

```ts
import { api, can, live, me, onAppChange } from '@housekey/client';

onAppChange();
const { person } = await me();
if (can('notes.read')) console.log(person.name, await api('notes'));

// Load the notes again whenever they change on another device.
const reload = async () => console.log(await api('notes'));
const stop = live.subscribe('notes.changes', { reset: reload, message: reload, status: (s) => console.log(s) });
```

`live.subscribe` shares one WebSocket per page, reconnects by itself, and starts every (re)connect with `reset()` followed by the topic's kept values. The status is `'connecting'`, `'live'`, `'offline'` or `'forbidden'`.

Every Housekey instance also serves the toolkit at `/_hk/client.js`, for apps without a bundler. `client.d.ts` in this package has the types for that address. The [app contract](https://github.com/UseHousekey/housekey/blob/main/docs/app-contract.md) describes both ways.

Part of [Housekey](https://github.com/UseHousekey/housekey), a small self-hosted home for the web apps of your family. All `@housekey/*` packages are released together with one version number; use the same version of each.
