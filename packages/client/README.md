# @housekey/client

Browser toolkit for Housekey apps: who is signed in, what they may do, calls to module APIs, live updates, notifications and adding the app to the home screen.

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

`onMeChange(fn)` calls `fn` with the new `me()` when the admin changes this person's roles, permissions, settings or name, within about a second and without a reload, also when the page has no topic yet (it keeps the WebSocket open for that):

```ts
import { onMeChange } from '@housekey/client';

onMeChange((who) => render(who)); // for example: subscribe to the topics a new role allows
```

```ts
import { push } from '@housekey/client';

// From a tap on the app's own switch: asks the permission and registers this device.
const state = await push.enable(); // 'on', or 'blocked' when the person said no
```

`push.state()` is `'unsupported'`, `'install-first'` (iPhone or iPad outside the home-screen app: offer `install.showSteps()`, below), `'off'`, `'on'` or `'blocked'`. `push.disable()` turns them off for this device until it signs out. A device that has them on registers again by itself after signing in again or a key change. The framework's service worker shows the notifications. Details, with a complete switch, in the app contract.

```ts
import { install } from '@housekey/client';

// From a tap on the app's own "Add to home screen" button.
if (install.can() === 'prompt') await install.prompt(); // the browser's own dialog
else if (install.can() === 'instructions') await install.showSteps(); // iPhone and iPad: Share → Add to Home Screen
```

`install.can()` is `'prompt'`, `'instructions'`, `'installed'` or `'none'` (for example inside Instagram or WhatsApp), and `install.onChange(fn)` tells when it changes. `/_hk/boot.js` keeps the browser's early install offer, so an app whose code loads late still gets it. An app with its own install button sets `"install": "own"` in the `"housekey"` member of its manifest, so the browser's own install banner is held back.

When the device signs out with `signOut()`, or a request finds its session revoked or gone (`api()`, `me()`, or `handleStatus()` for requests made another way), the toolkit clears what apps stored on the device: Cache Storage (except the service worker's precache), `localStorage`, `sessionStorage`, IndexedDB and the origin private file system, and closes its notifications. It waits at most 3 seconds for that, then goes to `/` (a revoked session, or a page opened signed in whose session is gone, gets the no-access screen instead, which stays until the person leaves it). The welcome page clears the same way, so a device that left half-way is cleaned on its next visit, and `me()` clears and reloads when it answers for another person than the one whose data the device holds. Still key what your app stores by `me().person.id`: some browsers can't list their IndexedDB databases.

Every Housekey instance also serves the toolkit at `/_hk/client.js`, for apps without a bundler. `client.d.ts` in this package has the types for that address. The [app contract](https://github.com/UseHousekey/housekey/blob/main/docs/app-contract.md) describes both ways.

Part of [Housekey](https://github.com/UseHousekey/housekey), a small self-hosted home for the web apps of your family. All `@housekey/*` packages are released together with one version number; use the same version of each.
