# @housekey/client

Browser toolkit for Housekey apps: who is signed in, what they may do, calls to module APIs, live updates and notifications.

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

```ts
import { push } from '@housekey/client';

// From a tap on the app's own switch: asks the permission and registers this device.
const state = await push.enable(); // 'on', or 'blocked' when the person said no
```

`push.state()` is `'unsupported'`, `'install-first'` (iPhone or iPad outside the home-screen app: the app should show how to add itself there, as Housekey shows no such guidance), `'off'`, `'on'` or `'blocked'`. `push.disable()` turns them off for this device until it signs out. A device that has them on registers again by itself after signing in again or a key change. The framework's service worker shows the notifications. Details, with a complete switch, in the app contract.

Every Housekey instance also serves the toolkit at `/_hk/client.js`, for apps without a bundler. `client.d.ts` in this package has the types for that address. The [app contract](https://github.com/UseHousekey/housekey/blob/main/docs/app-contract.md) describes both ways.

Part of [Housekey](https://github.com/UseHousekey/housekey), a small self-hosted home for the web apps of your family. All `@housekey/*` packages are released together with one version number; use the same version of each.
