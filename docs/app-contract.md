# App contract

> Housekey is under construction. This contract describes v1. `GET /api/me`, the error format and `npm run seed:local` exist already (`app` in `/api/me` is always `null` until app serving lands); the rest is **planned** until the build CLI and toolkit land.

An app is a folder of static files with an `app.json` and an `index.html`. It can be written in anything that produces static files: plain HTML and JavaScript, a Vite build, Blazor WebAssembly, and so on.

## Folder layout

```
my-app/
  app.json      app metadata (required)
  index.html    entry page (required)
  ...           any other static files
```

List the folder in your instance's `housekey.apps.json`. The build copies everything except `index.html` to `/apps/<id>/`; the entry page is served by the Worker.

**App folders are public.** Anyone can download the files under `/apps/<id>/`. Never put secrets or personal data in an app.

## app.json

Strict JSON. Unknown keys are a build error.

| Field | Required | Rule |
|---|---|---|
| `id` | yes | `^[a-z][a-z0-9-]{1,31}$`, unique across the instance |
| `name` | yes | Name shown when installed |
| `shortName` | no | Short name for the home screen, 12 characters or fewer recommended |
| `description` | no | Shown to the admin when assigning apps |
| `icon` | yes | Square PNG, at least 512 px, path relative to the folder |
| `maskableIcon` | no | Square PNG, at least 512 px, with safe-zone padding |
| `appleTouchIcon` | no | 180 × 180 PNG; falls back to `icon` |
| `themeColor` | yes | `#rrggbb` |
| `backgroundColor` | yes | `#rrggbb` |
| `permissions` | no | Permissions the app expects; the admin is warned when assigning the app to someone who lacks them |

```json
{
  "id": "notes",
  "name": "Notes",
  "shortName": "Notes",
  "icon": "icon-512.png",
  "themeColor": "#2554d9",
  "backgroundColor": "#ffffff",
  "permissions": ["notes.read", "notes.write"]
}
```

## Paths and the base URL

- The app lives at `/apps/<id>/`. The build sets `<base href="/apps/<id>/">` in `index.html`, replacing any existing `<base>` (with a warning).
- Use **relative URLs** for your own files (`app.js`, `img/logo.png`).
- Call APIs with **root-absolute URLs**: `/api/me`, `/api/<module>/...`.
- Don't add your own manifest link, theme-color or Apple home-screen tags; the build replaces them with the framework's (with a warning).
- Don't register a service worker; the framework owns `/sw.js`.
- `index.html` must have a `<head>`.
- When opened at `/`, the framework changes the visible URL to `/apps/<id>/` before your code runs. Client-side routes under `/apps/<id>/...` load the entry page on reload.
- A request for a file that doesn't exist returns a JSON 404, never the entry page.

## Who is signed in: `GET /api/me`

```json
{
  "person": { "id": "k3J…", "name": "Grandma" },
  "permissions": ["notes.read", "notes.write"],
  "settings": {},
  "app": { "id": "notes", "version": "9f2c…" },
  "locale": "en",
  "viewAs": null
}
```

- `settings` is a JSON object the admin edits per person. Apps can read it but not change it in v1.
- `viewAs` is `{ "adminName": "…" }` while the admin views the app as this person. Writes are refused during that time.

## Errors

All API errors are JSON: `{ "error": "<code>", "message"?: "…" }`.

| Code | Status | Meaning |
|---|---|---|
| `unauthenticated` | 401 | Not signed in |
| `revoked` | 401 | This device's access was revoked |
| `forbidden` | 403 | Missing permission |
| `bad_origin` | 403 | Cross-site request |
| `stepup_required` | 403 | Admin API only: step-up missing or expired |
| `view_as_read_only` | 403 | Write attempted while the admin views as this person |
| `not_found` | 404 | Unknown route or item |
| `payload_too_large` | 413 | Body too large |
| `unsupported_media_type` | 415 | Body is not JSON |
| `invalid_body` | 400 | Malformed JSON |
| `rate_limited` | 429 | Too many attempts; see `Retry-After` |
| `setup_required` | 503 | The instance isn't set up yet |
| `internal` | 500 | Server error |

Modules may return their own codes.

## Client toolkit

Import `@housekey/client` in a bundled app, or load `/_hk/client.js` as an ES module in any other app.

```ts
import { me, can, api, signOut, pairing, install, onAppChange } from '@housekey/client';

const who = await me();            // cached per page; me({ refresh: true }) to refetch
if (can('notes.write')) { /* show edit UI */ }   // throws "not_ready" before me() resolved

const notes = await api<Note[]>('notes', '/');   // GET /api/notes/
await api('notes', '/', { method: 'POST', json: { body: 'Milk' } });
```

| Function | Behaviour |
|---|---|
| `me(opts?)` | Fetches `/api/me`, cached per page. |
| `can(permission)` | Checks the cached permissions. |
| `api(module, path, init?)` | Fetches `/api/<module><path>` (`path` is `""` or starts with `/`). Sends `json` as a JSON body. Returns parsed JSON, or `undefined` for 204. Throws `HousekeyError { status, code, message? }`; a network failure is `{ status: 0, code: "network" }`. On `revoked` it clears caches and shows a no-access screen; on `unauthenticated` it goes to `/`. |
| `signOut()` | Signs this device out, clears app caches and goes to `/`. |
| `pairing.createCode()` | Creates an 8-digit pairing code for signing in the installed app on iPhone. Returns `{ code, expiresAt }`. |
| `install.platform()` | `'ios-safari'`, `'ios-standalone'`, `'android'`, `'desktop'`, `'in-app-browser'` or `'other'`, for showing install instructions. |
| `install.isStandalone()` | Whether the app runs installed. |
| `onAppChange()` | Starts watching for a changed app assignment or new app version (on load and when the app returns to the foreground, at most once a minute). On a change it clears app caches and reloads. Does nothing when the page wasn't served by Housekey (for example a Vite dev server). |

## Untrusted data

Names, settings and module data are written by other people. Render them as text (`textContent`, or your framework's default escaping), never as HTML (`innerHTML`). The example app follows this rule.

## Offline and app switching

The framework service worker caches your app's files as they are used and serves them when offline; the entry page falls back to an offline screen if it was never cached. Files are fetched network-first, so after a deploy the app gets a consistent new set. If the admin assigns a different app or you deploy a new version, `onAppChange()` reloads the app the next time it is opened or brought to the foreground.

## Languages

The instance has one locale (`en` by default, `nl` also shipped). Your app reads it from `me().locale`. Translating the app itself is up to the app.

## Blazor WebAssembly

- Keep a `<base href>` in `index.html`; the build rewrites it to `/apps/<id>/`.
- Set `HttpClient.BaseAddress` to the site origin (not the base href), because API URLs are `/api/...`.
- Don't use Blazor's PWA service worker template.
- Set `cacheBootResources: false` in the Blazor start options; the framework service worker handles caching.
- Import the toolkit through JS interop: `await JS.InvokeAsync<IJSObjectReference>("import", "/_hk/client.js")`.
- `JSException` loses the error fields, so wrap toolkit calls in a small JavaScript function that returns a plain object such as `{ ok, status, code, data }`.
- Commit the published output (`wwwroot`) and point `housekey.apps.json` at it; the Cloudflare build environment has no .NET SDK.

## Development loop

- `npm run dev` builds everything and starts `wrangler dev` on `http://localhost:8787`.
- `npm run seed:local` creates roles, people and app assignments from a JSON file (default `scripts/seed.example.json`; pass another path as `npm run seed:local -- my-seed.json`) in the local database, marks setup complete and prints invite links to open. Options: `--base-url <url>` for the printed links, `--days <1-30>` for invite validity.
- For a faster loop you can run your app's own dev server (for example Vite) with a proxy for `/api`, `/_hk` and `/manifest` to `http://localhost:8787` that rewrites the `Origin` header to the proxy target. `onAppChange()` does nothing in that setup.
- Testing on a real phone needs HTTPS: `wrangler dev --local-protocol https` plus a tunnel.
