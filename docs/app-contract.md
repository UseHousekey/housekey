# App contract

An app is a folder of static files with an `app.json` and an `index.html`. It can be written in anything that produces static files: plain HTML and JavaScript, a Vite build, Blazor WebAssembly, and so on. The repository ships one example app, `examples/apps/notes` (TypeScript, Vite, plain DOM), which talks to the example notes module.

An instance normally has **one app** that everyone in the household uses, and every signed-in person gets it without the admin assigning anything. The app adapts to each person through `/api/me` (see [One app for everyone](#one-app-for-everyone)). Serving [several apps](#several-apps-advanced), with the admin assigning who gets which, is an optional, advanced setup.

## Folder layout

```
my-app/
  app.json      app metadata (required)
  index.html    entry page (required)
  ...           any other static files
```

List the folder in your instance's `housekey.apps.json` (paths are relative to that file):

```json
{ "apps": ["examples/apps/notes/dist", "apps/photos"] }
```

Use forward slashes and paths relative to the file; the build rejects absolute paths and backslashes, because the deploy build runs on Linux.

The build copies everything except `index.html` to `/apps/<id>/`; the entry page is served by the Worker. Files ending in `.br` or `.gz` are skipped when the uncompressed file is also there (Cloudflare compresses files itself). A file over 25 MiB, or more than 20 000 files in total, fails the build.

**App folders are public.** Anyone can download the files under `/apps/<id>/`. Never put secrets or personal data in an app.

## app.json

Strict JSON. Unknown keys are a build error.

| Field | Required | Rule |
|---|---|---|
| `id` | yes | `^[a-z][a-z0-9-]{1,31}$`, unique across the instance |
| `name` | yes | Name shown when installed |
| `shortName` | no | Short name for the home screen, 12 characters or fewer recommended |
| `description` | no | Shown to the admin when choosing between [several apps](#several-apps-advanced) |
| `icon` | yes | Square PNG, at least 512 px, path relative to the folder (inside it) |
| `maskableIcon` | no | Square PNG, at least 512 px, with safe-zone padding |
| `appleTouchIcon` | no | 180 × 180 PNG; falls back to `icon` |
| `themeColor` | yes | `#rrggbb` |
| `backgroundColor` | yes | `#rrggbb` |
| `permissions` | no | Permissions the app expects; the admin is warned on the page of a person who lacks them |

```json
{
  "id": "notes",
  "name": "Notes",
  "shortName": "Notes",
  "icon": "icon-512.png",
  "themeColor": "#2554d9",
  "backgroundColor": "#ffffff",
  "permissions": ["notes.read"]
}
```

Put `permissions` to the minimum the app needs to be useful; the notes example lists `notes.read` and hides its write controls for people without `notes.write`.

## Paths and the base URL

- The app lives at `/apps/<id>/`. The build sets `<base href="/apps/<id>/">` in `index.html`, replacing any existing `<base>`; it warns when that base was anything other than `/` or `./`, the defaults of the usual templates.
- Use **relative URLs** for your own files (`app.js`, `img/logo.png`). The build warns about root-absolute `src`/`href` values other than `/`, `/apps/<id>/…`, `/_hk/…`, `/api/…` and `/manifest/…`.
- Call APIs with **root-absolute URLs**: `/api/me`, `/api/<module>/...`.
- Don't add your own manifest link, `theme-color`, Apple touch icon, `apple-mobile-web-app-capable`, `apple-mobile-web-app-title` or `mobile-web-app-capable`; the build replaces them with the framework's (with a warning). `apple-mobile-web-app-status-bar-style` and `apple-touch-startup-image` are yours and are kept.
- Don't register a service worker; the framework owns `/sw.js` (the build warns when `index.html` or a script calls `serviceWorker.register`).
- `index.html` must have a `<head>` element (the build fails without one).
- The build inserts, right after `<meta charset>` (or at the start of `<head>`, or before a script that comes earlier): `<base>`, the manifest link, `theme-color`, the Apple touch icon and web-app tags, and a placeholder that becomes `<meta name="hk-runtime" data-locale="en" data-view-as="0">` per request. `<script src="/_hk/boot.js">` goes before your first script. The rest of the file is left as it is.
- The entry page is sent with `Content-Security-Policy: object-src 'none'; base-uri 'self'; frame-ancestors 'none'` and `X-Frame-Options: DENY`; add stricter rules in a `<meta http-equiv>` if you like. Every other file the app ships is sent with `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and the same policy, so no page can be framed, not even by the app itself (all apps share one origin, so allowing same-origin framing would let one app frame another).
- When opened at `/`, the framework changes the visible URL to `/apps/<id>/` before your code runs. Client-side routes under `/apps/<id>/...` load the entry page on reload.
- A script, style or `fetch()` request for a file that doesn't exist returns a JSON 404; a page navigation under `/apps/<id>/` returns the entry page.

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
- `app` is the app the person gets. With one app that is always that app. With [several apps](#several-apps-advanced) it is the app assigned to them while it is in the build, else the default app. It is `null` only when no app applies: the build has no apps, or there are several apps, no default and no assigned app in the build; an app page normally never sees that, because the person gets the "no app yet" page instead.
- `viewAs` is `{ "adminName": "…" }` while the admin views the app as this person. Writes are refused during that time.

### One app for everyone

`/api/me` carries everything an app needs to look and behave differently per person, so one app can serve the whole household:

- **Name** (`person.name`): greet the person, label their things.
- **Permissions** (`permissions`, or `can()` in the toolkit): show a tile, button or section only to people who may use it. The admin grants permissions through roles. Hiding UI is a convenience, not security: module routes check the permission on the server anyway.
- **Settings** (`settings`): a free-form JSON object the admin edits per person (person page → **Advanced** → **Settings (JSON)**, at most 8 KB). Your app decides which keys it reads. Treat every value as untrusted input: check its type, fall back to a default, and render strings as text.

The notes example shows all three: it greets the person by name, shows the editor only with `notes.write`, shows a **Manage the household** tile only with the `admin` permission, and switches to a simple mode (larger text, no dates, no delete or sign-out buttons) when the person's settings contain `"simpleMode": true`:

```ts
const who = await me();
const simple = who.settings.simpleMode === true;
document.body.classList.toggle('simple', simple);
if (can('admin')) showHouseholdTile();
if (can('notes.write')) showEditor();
```

Document the settings keys your app understands, so the admin knows what to type.

### View-as

When the admin views the app as someone, your app runs exactly as for that person: `/api/me` describes them and module APIs act as them, but every request other than `GET`/`HEAD` is refused with `view_as_read_only` (403), including pairing codes. This lasts until the admin stops viewing, not on a timer. When `me().viewAs` is set, hide or disable your write UI, and show a friendly message for `view_as_read_only` instead of a generic failure. The page's runtime tag has `data-view-as="1"` and the response carries `X-Hk-View-As: 1`. `/_hk/boot.js` shows a fixed banner at the top of the page with a link back to the admin section, where the admin stops viewing.

The banner must not hide your content. By default `/_hk/boot.js` adds the banner height to the `padding-top` of `<body>`, which is enough for normal flow layouts. It also sets the CSS variable `--hk-banner-height` on `<html>` (unset outside view-as): give fixed or sticky headers `top: var(--hk-banner-height, 0px)`. A layout that handles the offset itself (for example a full-height app shell) opts out of the body padding with `<meta name="hk-banner" content="manual">` and uses the variable. When view-as ends, the page reloads the next time it becomes visible. Signing out is refused during view-as too: `signOut()` throws a `HousekeyError` with code `view_as_read_only` and changes nothing, so show the same read-only message.

## Errors

All API errors are JSON: `{ "error": "<code>", "reason"?: "<detail code>", "message"?: "…" }`. `message` is English text for developers; show your own text based on `error` (and `reason`, where present: a stable code for one specific cause, such as `name_required` with `invalid_body`).

| Code | Status | Meaning |
|---|---|---|
| `unauthenticated` | 401 | Not signed in |
| `revoked` | 401 | This device's access was revoked |
| `forbidden` | 403 | Missing permission |
| `bad_origin` | 403 | Cross-site request |
| `stepup_required` | 403 | Admin API only: step-up missing or expired |
| `single_admin` | 409 | Admin API only: the change would make a second admin or leave none |
| `view_as_read_only` | 403 | Write attempted while the admin views as this person |
| `not_found` | 404 | Unknown route or item |
| `payload_too_large` | 413 | Body too large |
| `unsupported_media_type` | 415 | Body is not JSON |
| `invalid_body` | 400 | Malformed JSON or an invalid value (see `message`) |
| `rate_limited` | 429 | Too many attempts; see `Retry-After` |
| `setup_required` | 503 | The instance isn't set up yet |
| `module_unconfigured` | 503 | The module behind this API is missing a secret on the server; the admin section shows which under Roles. Other APIs keep working |
| `internal` | 500 | Server error |

Modules may return their own codes.

## Client toolkit

Apps inside this repository's npm workspaces import `@housekey/client` and get it bundled. Apps built elsewhere load the same toolkit from the server at `/_hk/client.js`, an ES module.

A plain script needs nothing else:

```html
<script type="module">
  import { me, api } from '/_hk/client.js';
</script>
```

With TypeScript and Vite, copy `packages/client/client.d.ts` from the repository into your app as `src/housekey-client.d.ts`, map the URL to it in `tsconfig.json`, keep it out of the bundle, and import it statically:

```jsonc
// tsconfig.json
{ "compilerOptions": { "paths": { "/_hk/client.js": ["./src/housekey-client.d.ts"] } } }
```

```ts
// vite.config.ts
export default defineConfig({ base: './', build: { rollupOptions: { external: ['/_hk/client.js'] } } });

// src/main.ts
import { me, api } from '/_hk/client.js';
```

Use one variant per page: a bundled copy and `/_hk/client.js` keep separate state (separate `me()` caches, and `instanceof HousekeyError` only matches errors of its own copy).

```ts
import { me, can, api, signOut, pairing, install, onAppChange } from '@housekey/client';

onAppChange();                     // once, at startup
const who = await me();            // cached per page; me({ refresh: true }) to refetch
if (can('notes.write') && !who.viewAs) { /* show edit UI */ }

const { notes } = await api<{ notes: Note[] }>('notes');          // GET /api/notes
await api('notes', '', { json: { body: 'Milk' } });               // POST /api/notes
await api('notes', `/${id}`, { method: 'PUT', json: { body } });  // PUT /api/notes/<id>
```

| Function | Behaviour |
|---|---|
| `me(opts?)` | Fetches `/api/me` (type `MeResponse`, also exported as `Me`), cached per page. |
| `can(permission)` | Checks the cached permissions. Throws `HousekeyError` `not_ready` (status 0) until `me()` has resolved. |
| `api(module, path?, init?)` | Fetches `/api/<module><path>`. `path` is `""` or starts with `/`, may carry a query string (`api('notes', '/?limit=20')`) and must stay under `/api/<module>/`; encode parameters with `encodeURIComponent`. `init` is `fetch` options plus `json`, a value sent as the JSON body; with `json` and no `method` it POSTs. Resolves with the parsed JSON, or `undefined` for 204. Always returns a promise: invalid arguments (a bad module id, a path that leaves the module, `json` with GET or HEAD) reject with a `TypeError`, failures with a `HousekeyError`. On `revoked` it clears the app caches and shows the framework's no-access screen; on `unauthenticated` it goes to `/` (on a page not served by Housekey, such as a dev server, it only rejects). |
| `HousekeyError` | `status`, `code` (the `error` field; `network` with status 0 when the server can't be reached), `reason` and `detail` (the server's `reason` and `message`), and `retryAfter` in seconds for `rate_limited`. `message` always starts with the code (`forbidden: …`), so it survives being turned into a plain string, for example by Blazor's `JSException`. |
| `handleStatus(status, body?)` | The `revoked`/`unauthenticated` handling of `api()`, for requests your app makes some other way (for example Blazor's `HttpClient`). Pass the status and the parsed error body. |
| `signOut()` | Signs this device out, clears the app caches and goes to `/`. If the request fails it rejects (`network`, or the server's code) and changes nothing, so the device is not left signed in while looking signed out. During view-as it rejects with `view_as_read_only`. |
| `pairing.show()` | Creates a pairing code and shows it in a framework dialog, with the localised instructions and warning and the expiry time. Resolves with `{ code, expiresAt }`; rejects like `createCode()`. |
| `pairing.createCode()` | Creates an 8-digit pairing code for signing in the installed app on iPhone. Returns `{ code, expiresAt }`. At most 3 per device per hour (`rate_limited` after that, with `retryAfter`); a new code cancels the previous one. For the admin it answers `stepup_required`: the admin pairs devices from the admin section. |
| `pairing.format(code)` | Formats a code for display: `1234 5678`. |
| `clearAppCaches()` | Deletes the service worker's page and app caches. |
| `install.platform()` | `'ios-safari'`, `'ios-standalone'`, `'android'`, `'desktop'`, `'in-app-browser'` or `'other'`, for showing install instructions. |
| `install.isStandalone()` | Whether the app runs installed. |
| `onAppChange()` | **Call once at startup.** Watches for a different app for this person (only possible with several apps), a new app version, or a different person behind the session (view-as starting or ending, another person joining on this device), on load and when the app returns to the foreground, at most once a minute. On a change it clears the app caches and reloads. Does nothing when the page wasn't served by Housekey (for example a Vite dev server). |

## Storing data on the device

Several people can use the same device one after another, and the admin can view the app as someone else on theirs. Key everything your app keeps in `localStorage`, `IndexedDB` or its own caches by `me().person.id` (the notes example stores its draft as `notes.draft.<person id>`), and never show data stored under another id. The framework also asks the browser to clear the site's caches and storage (`Clear-Site-Data: "cache", "storage"`) when a device signs out, when the device's session was revoked or has otherwise ended, and when an invite or pairing code signs in a device that already had a session; this also removes the service worker, which `/_hk/boot.js` registers again. Treat that as a safety net: not every browser supports it fully, so keying by person id is the rule.

## Pairing an installed iPhone app

On iPhone, an app added to the home screen does not share Safari's cookies, so it starts signed out. Show a pairing button in your app when `install.platform()` is `'ios-safari'` and call `pairing.show()`: it displays the code with the text "Type this into the app on this phone. Never read it out or send it to anyone." in the instance language. (If you build your own dialog with `pairing.createCode()`, show that same warning.) The installed app opens on the framework's welcome page, which in standalone mode shows a code field. A correct code signs the installed app in as the same person. Codes are valid for 10 minutes and work once.

iOS keeps the name and icon an app had when it was added to the home screen. With several apps, after the admin gives someone a different app, the installed icon opens the new app but keeps the old name and icon until the person removes it and adds it again.

## Untrusted data and the trust model

Names, settings and module data are written by other people. Render them as text (`textContent`, or your framework's default escaping), never as HTML (`innerHTML`). The notes example renders every note with `textContent`.

All apps share one origin with each other and with the framework. Any script running in an app page acts as the signed-in person: it can call every module API they may use, and it can create a pairing code, which signs in another device as that person. So a cross-site scripting bug in one app is a bug in all of them: only install apps you trust, and keep them free of HTML injection. Every pairing code is recorded in the audit log as `pair.create`, with the person it was created for; check the log if you suspect misuse.

## Offline and app switching

The framework service worker caches your app's entry page and files as they are used while it controls the page, and serves them when offline. The first load after joining happens before the service worker is active, so offline use works once the app has been opened again while online (normally from the second launch); after that every path under `/apps/<id>/` works offline. A page that was never cached shows an offline screen (in the instance language, remembered by `/_hk/boot.js`). `me()` throws a `network` error offline, so handle it. Files are fetched network-first, so after a deploy the app usually gets the new set; on a very slow network old and new files can mix until the next reload. If the person gets a different app or you deploy a new version, `onAppChange()` reloads the app the next time it is opened or brought to the foreground.

## Several apps (advanced)

One app that adapts per person covers most households. When people need genuinely different apps (each with its own name, icon and colours on the home screen), list several folders in `housekey.apps.json` and name the default:

```json
{
  "apps": ["apps/family", "apps/grandma"],
  "defaultApp": "family"
}
```

- With two or more apps the admin section shows an app picker on each person's page (and the app next to each name in the list). Leaving it on **Default app** gives the person the default.
- A person gets the app assigned to them while it is in the build; otherwise (nothing assigned, or the assigned app was removed from `housekey.apps.json`) they get the default app.
- `"defaultApp"` is optional and must be one of the listed apps. With a single app it is not needed: that app is the default. With several apps and no `"defaultApp"`, people without an assigned app see a "no app yet" page.
- Once a default exists there is no "no app" choice: everyone gets an app. To keep someone out, disable them or give them no permissions.
- All apps share one origin, one service worker and one sign-in, so a person moved to another app keeps their installed icon (see [Pairing](#pairing-an-installed-iphone-app) for the iPhone caveat).

## Languages

The instance has one locale (`en` by default, `nl` also shipped). Your app reads it from `me().locale`. Translating the app itself is up to the app; the notes example ships English and Dutch strings.

## Accessibility

Framework pages, the banner and the toolkit's dialogs are keyboard-usable and use the instance language. In your app: set `<html lang>` from `me().locale`, keep text as text (not images), give buttons and form fields visible labels, and keep touch targets at least 44 px high. If your app has client-side routes, move focus to the new page's heading and update `document.title` on each route change.

## Vite

`examples/apps/notes` is a complete Vite app. The points that matter:

- Set `base: './'` in `vite.config.ts`. With the default `'/'`, Vite writes `/assets/…` URLs, which the build warns about and which don't load at `/apps/<id>/`.
- Put `app.json` and the icons in `public/`, so Vite copies them unchanged into `dist/`.
- Your apps go in `apps/<name>`, one npm workspace each (run `npm install` once so it is linked). Every workspace under `apps/` and `examples/apps/` with a `build` script is built by `npm run build` before the Housekey build; `dist/` is not committed.
- List the build output, not the source folder: `"apps/myapp/dist"` in `housekey.apps.json`. An app built outside the workspaces must be built before `npm run build`, or the build stops with "app folder … not found".
- A client-side router takes its base from the document, not from `import.meta.env.BASE_URL` (which is `./`): `new URL(document.baseURI).pathname` is `/apps/<id>/`.

## Blazor WebAssembly

- Use the **standalone** template (`dotnet new blazorwasm`). The "Blazor Web App" template needs an ASP.NET server and has no `index.html`.
- Put `app.json` and the icons in the project's `wwwroot/`, so `dotnet publish` copies them next to `index.html`.
- Keep the `<base href>` in `index.html`; the build rewrites it to `/apps/<id>/`.
- Don't use the PWA template's service worker; the framework owns the service worker.
- Turn off Blazor's own cache of boot resources in the project file, so the framework's service worker is the only cache: `<BlazorCacheBootResources>false</BlazorCacheBootResources>`. Check that your .NET version still has this property; newer versions may already leave caching to the browser.
- Optionally add `<CompressionEnabled>false</CompressionEnabled>`: Cloudflare compresses files itself and the build skips `.br`/`.gz` files anyway.
- Publish to a folder outside `bin/` and `obj/`, which the usual .NET `.gitignore` excludes: `dotnet publish -c Release -o ../apps/myapp-publish`, then list `apps/myapp-publish/wwwroot` in `housekey.apps.json` and commit that folder. The Cloudflare build environment has no .NET SDK.
- Keep Git from changing the published files. The repository normalises line endings of text files, which changes the bytes of published `.js`, `.json` and `.css` files, and Blazor checks their integrity hashes, so the app then fails only after deploying. Add a line like `apps/myapp-publish/** -text` to `.gitattributes` before committing the folder (`git add --renormalize` fixes a folder committed earlier). Also check that the folder is not ignored: the root `.gitignore` ignores every folder named `dist`, so don't publish into one.
- API URLs are root-absolute (`/api/...`), so give `HttpClient` the site origin, not the base href:

  ```csharp
  var origin = new Uri(new Uri(builder.HostEnvironment.BaseAddress).GetLeftPart(UriPartial.Authority));
  builder.Services.AddScoped(sp => new HttpClient(new HousekeyHandler(sp.GetRequiredService<IJSRuntime>())) { BaseAddress = origin });
  ```

- `HttpClient` requests bypass the toolkit's handling of a revoked session. Add a `DelegatingHandler` that, on a 401, reads the JSON body and calls `handleStatus(status, body)` through JS interop, so the person gets the same no-access screen as with `api()`. A sketch to adapt:

  ```csharp
  public sealed class HousekeyHandler : DelegatingHandler
  {
      private readonly IJSRuntime js;
      private IJSObjectReference? module;

      public HousekeyHandler(IJSRuntime js)
      {
          this.js = js;
          InnerHandler = new HttpClientHandler();
      }

      private async ValueTask<IJSObjectReference> ModuleAsync() =>
          module ??= await js.InvokeAsync<IJSObjectReference>("import", "/_hk/client.js");

      protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
      {
          var response = await base.SendAsync(request, ct);
          if (response.StatusCode == HttpStatusCode.Unauthorized)
          {
              await response.Content.LoadIntoBufferAsync();
              var body = await response.Content.ReadFromJsonAsync<JsonElement>(cancellationToken: ct);
              await (await ModuleAsync()).InvokeVoidAsync("handleStatus", 401, body);
          }
          return response;
      }
  }
  ```

- Call `onAppChange()` once, for example in `App.razor`:

  ```csharp
  protected override async Task OnAfterRenderAsync(bool firstRender)
  {
      if (!firstRender) return;
      var hk = await JS.InvokeAsync<IJSObjectReference>("import", "/_hk/client.js");
      await hk.InvokeVoidAsync("onAppChange");
  }
  ```
- `JSException` keeps only the message; `HousekeyError.message` starts with the error code, so you can still tell `view_as_read_only` from `network`.

## Development loop

- `npm run build` builds the app workspaces (`apps/*` and `examples/apps/*`), validates and builds every app in `housekey.apps.json` and prints warnings; `npm run dev` builds and starts `wrangler dev` on `http://localhost:8787`. Re-run the build after changing an app (the entry page is built into the Worker).
- `npm run seed:local` creates roles and people (with their settings) from a JSON file (default `scripts/seed.example.json`, which gives Alice and Bob read and write access to notes, and Grandma read access only with simple mode on; pass another path as `npm run seed:local -- my-seed.json`) in the local database, marks setup complete and prints invite links to open. Options: `--base-url <url>` for the printed links, `--days <1-30>` for invite validity, `--persist-to <dir>` for a non-default local state directory (as with `wrangler dev --persist-to`), `--out <file>` to also write the links as JSON. With several apps, an optional `app` per person picks an app id from `housekey.apps.json`; without it (or with an unknown id) the person gets the default app.
- For a faster loop, run your app's own dev server next to `npm run dev`. The notes example does this with `npm run dev -w examples/apps/notes`:
  - Open an invite link on `http://localhost:8787` first. Cookies don't depend on the port, so the session then also works on the dev server's port (Safari may not send the cookie to `http://localhost`; use Chrome or Firefox for this).
  - Proxy `/api`, `/_hk` and `/manifest` to `http://localhost:8787`. The framework checks the `Origin` header on every write (Vite's `changeOrigin` changes `Host`, not `Origin`), so rewrite it for the dev server's own requests only; any other site's Origin passes through and is still refused:

    ```ts
    const target = 'http://localhost:8787';
    const port = 5173;
    const proxy = {
      target,
      configure: (p) =>
        p.on('proxyReq', (proxyReq, req) => {
          if (req.headers.origin === `http://localhost:${port}`) proxyReq.setHeader('origin', target);
        }),
    };
    export default defineConfig({ base: './', server: { port, strictPort: true, proxy: { '/api': proxy, '/_hk': proxy, '/manifest': proxy } } });
    ```

  - On the dev server, `onAppChange()` does nothing, and an `unauthenticated` error only rejects instead of going to `/` (which would be the dev server itself).
  - Blazor's `dotnet watch` has no such proxy; use the full `npm run build` and `npm run dev` loop.
- Testing on a real phone needs HTTPS: `wrangler dev --local-protocol https` plus a tunnel. The tunnel must keep the original `Host` header (or the public hostname must reach the Worker unchanged); if it rewrites `Host` to `localhost`, every write, starting with **Join**, is refused with `bad_origin`, because the `Origin` the phone sends no longer matches. Passkeys and cookies belong to the tunnel's hostname.
