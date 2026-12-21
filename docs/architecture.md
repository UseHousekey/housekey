# Architecture

This document describes how Housekey v1 works: its components, how a request is handled, the data model and the security model.

## Components

| Package | Role |
|---|---|
| `packages/core` (`@housekey/core`) | The portable core (its public API is `@housekey/core`; `@housekey/core/internal` exposes services for adapters and tests, without stability promises): HTTP routing (Hono), database schema (Drizzle, SQLite dialect), migrations runner, services (people, roles, invites, sessions, passkeys, audit), the live updates hub, server-rendered pages, translations. Uses only web-standard APIs: no Cloudflare or Node imports. |
| `packages/cloudflare` (`@housekey/cloudflare`) | The Cloudflare adapter: turns the core into a Worker, connects D1 and the static assets binding, and holds the live updates hub in the `HousekeyLive` Durable Object. |
| `packages/node` (`@housekey/node`) | The Node adapter: an HTTP server with a SQLite file (`node:sqlite`), a static file server and the live updates hub on WebSockets (`ws`), bundled into one file for `npm run start:node` and the Docker image. |
| `packages/client` (`@housekey/client`) | The browser toolkit for apps. Also served as `/_hk/client.js`. |
| `packages/admin-ui` (`@housekey/admin-ui`) | The admin single-page app (Preact), published as built static files. |
| `packages/build` (`@housekey/build`) | The build CLI, `housekey-build`: validates apps, processes their entry pages, checks that modules are portable, writes the generated app registry and assembles static assets and the service worker. Also builds the app workspaces, bundles the Node server, checks the Worker size and seeds a local database. |
| `packages/testing` (`@housekey/testing`) | Test helpers for modules: an in-memory instance on Node. |
| `packages/create` (`@housekey/create`) | `npm create @housekey@latest <folder>`: downloads the starter for its own version from GitHub into a new folder. Plain Node, no dependencies. |
| `examples/` | The notes module and app (the starter has its own copy of both) and `services/hello`, an example service for a remote module. |

Every package is published as plain ES modules with types (`dist/`), which Node can import directly. All of them share one version and depend on each other at exactly that version, and the build stops when an instance has installed different ones. Only the core depends on `drizzle-orm`, at one exact version, and passes it on: modules import `@housekey/core/drizzle`, the adapters take their database drivers from `@housekey/core/drivers`, so the framework and the modules always use the same copy. An instance's root `package.json` lists every Housekey package it uses: `@housekey/core` (its registry and modules import it), the adapter it runs on, `@housekey/client` for its apps and, as devDependencies, `@housekey/build` and, for module tests, `@housekey/testing`. Its apps and modules list them as `"*"`, so they take the root's copy and an update only changes the root.

An instance (your deployment) starts as a copy of the [starter](https://github.com/UseHousekey/housekey-starter) (through the Deploy button, **Use this template** or `npm create @housekey@latest`) and consists of:

- `housekey.apps.json`: which app folders to include (data only), for example `{ "apps": ["apps/notes/dist"] }`, usually one; with several, an optional `"defaultApp"` names the app for people without an assigned app. The build reads it and generates `src/generated/registry.ts` (not committed; `npm run build`, `dev`, `test` and `typecheck` regenerate it).
- `src/modules.ts`: the modules to load; `src/worker.ts` (the Worker entry) and `src/server.ts` (the Node entry) both load this list.
- `apps/<name>` and `modules/<name>`: the instance's own apps and modules, as npm workspaces; the starter comes with the notes app and module.
- `.dev.vars`: local settings (not committed).
- `wrangler.jsonc`: Cloudflare configuration (D1 database, static assets, the `HK_LIVE` Durable Object); in the starter also `Dockerfile` and `compose.example.yaml` for Docker.

This repository is a development instance of its own: `src/`, `wrangler.jsonc` and `housekey.apps.json` load the notes example from `examples/` for `npm run dev`. The framework's tests use their own entry (`test/worker.ts`, `test/wrangler.jsonc`, `test/housekey.apps.json`; `test/worker-one-app.ts` serves only the notes app for the single-app end-to-end test) and build into `dist/test/assets`, so they don't depend on, or overwrite, the instance's choices.

The core never imports a specific app or module. The instance passes them in.

## Request flow

1. Static files (app files under `/apps/<id>/`, framework files under `/_hk/`, the service worker `/sw.js`) are served by Cloudflare's asset layer without running the Worker. (On Node every request goes through the core; see [Adapters](#adapters).)
2. Everything else reaches the Worker: `/`, `/join/*`, `/pair`, `/setup`, `/manifest/*`, `/api/*`, `/admin*`, and any path under `/apps/*` that has no matching file.
3. On the first request in a fresh Worker instance, pending database migrations are applied.
4. The Worker resolves the session cookie with a single batched database query (session, person, roles, permission overrides).
5. Depending on the path:
   - `GET /` returns the person's app entry page, the welcome page (no session), or redirects to `/setup` (fresh install).
   - `/api/me` returns who is signed in.
   - `GET /api/hk/health` answers `{"status":"ok"}` (`no-store`) for container health checks and uptime monitors. It is handled before migrations, the Origin check and the setup gate, so it answers before setup, and it reveals nothing about the instance. It touches the database only while the migrations fail: it retries them and answers 503 (`{"status":"error"}`) until they succeed, for example after a failed update.
   - `/api/<module>/...` checks the route's permission and calls the module. For a remote module it checks the module's permission, then forwards the request to the module's service (a URL, or a service binding on Cloudflare) with only a few plain request headers and a 60-second ES256 token naming the person, and passes back the status, the body and a short list of response headers; the public keys are at `GET /api/hk/jwks`. See [Remote modules](module-contract.md#remote-modules).
   - `/api/admin/...` requires the admin permission and a step-up token.
   - `GET /api/hk/live` upgrades to a WebSocket for live updates, after the same session check as any API call and an `Origin` that must be the instance's; see [Live updates](#live-updates).
   - `/admin` and `/admin/*` are only served to the admin (everyone else gets a 404): paths with a file extension come from the static assets, every other path gets the admin page (`/admin/index.html`), so deep links survive a reload. `/admin/manifest.webmanifest` is served to anyone, because browsers fetch manifests without cookies. Admin responses are `private, no-store` and carry `Cross-Origin-Opener-Policy: same-origin`.

## Build

An instance's `npm run build` builds the app workspaces (`housekey-build apps`), runs the build CLI (`housekey-build`, from `@housekey/build`) and then checks the Worker (`housekey-build check-size`); in this repository it builds the packages first (`scripts/build-packages.mjs`). For each app folder listed in `housekey.apps.json` the build CLI:

1. reads the app's web app manifest (the file `<link rel="manifest">` in `index.html` points to, else `manifest.webmanifest`, else `manifest.json`), validates Housekey's `"housekey"` member strictly and checks the icons;
2. processes `index.html` with an HTML parser (base URL, manifest link, theme colour, Apple tags, runtime placeholder, boot script) and stores the result in the generated registry, together with the manifest fields and a version hash of the whole folder; an optional `join.html` or `welcome.html` is checked with the same parser (no scripts, forms, frames or outside files) and stored there too;
3. copies every other file (not `join.html` and `welcome.html`) to `dist/assets/apps/<id>/` (skipping `*.br`/`*.gz` files that have an uncompressed copy; any file over 25 MiB or more than 20 000 asset files in total fail the build);
4. writes `/_hk/theme/<id>.css` with the app's colours for the join and welcome pages.

It then adds the framework files under `/_hk/` (stylesheet, icon, `boot.js`, `client.js`, the offline page) and writes the precache list into the service worker, `/sw.js` (built on Workbox). The browser scripts and the service worker are bundled when the package is built, not in each instance. `housekey-build --registry-only` only writes the registry, which is enough for type checking; an instance's `npm run typecheck` runs it first.

### Serving an app

When an app is built, its `index.html` is processed once: the framework sets `<base href="/apps/<id>/">`, adds the manifest link, theme colour, Apple home-screen tags and the framework boot script (`/_hk/boot.js`). At request time the Worker only fills in a small runtime tag (locale, view-as flag).

The entry page is returned only for page navigations, at `/` or at a path under `/apps/<id>/` of the person's own app that is not a file. A person's app is the one the admin assigned to them while it is in the build, else the default app: the one named in `housekey.apps.json`, or the only app when there is one. So with a single app, everyone gets it without any assignment. Other requests for missing files get a JSON 404, so a missing script never receives HTML by mistake. Navigating to another person's app redirects to `/`.

The boot script registers the service worker and, when the page was opened at `/`, rewrites the visible URL to `/apps/<id>/` so client-side routers (including Blazor's) work under their base path. The installed app still starts at `/`.

The runtime tag is `<meta name="hk-runtime" data-locale="…" data-view-as="0|1">`. App documents are sent with `Cache-Control: no-store`, `Vary: Cookie`, `X-Frame-Options: DENY` and a baseline Content Security Policy.

Every app gets a cookie-free manifest at `/manifest/<id>.webmanifest`. All app manifests share `id: "/"` and `start_url: "/"`, so a person who is moved to a different app keeps the same installed icon (on iPhone, re-adding to the home screen updates its name and icon).

## Data model

All framework tables are prefixed `hk_`. Times are milliseconds since the epoch.

| Table | Holds |
|---|---|
| `hk_person` | Display name, assigned app id (only used with several apps), settings (JSON), disabled time. People are disabled, not deleted, in v1. |
| `hk_role`, `hk_person_role` | Roles (bundles of permission strings) and who has them. |
| `hk_person_permission` | Per-person allow/deny overrides. |
| `hk_invite` | Invites: token hash, expiry, used/revoked state, which session used it. |
| `hk_session` | One row per signed-in device: token hash, expiry, how it was created, label, step-up state, view-as target. |
| `hk_pair_code` | Short-lived pairing codes (hashed). |
| `hk_passkey` | The admin's passkeys. |
| `hk_challenge` | WebAuthn challenges (single use, 5 minutes). |
| `hk_rate` | Rate-limit counters. |
| `hk_audit` | Audit log of admin actions, sign-ins and security events. Never contains tokens or codes. |
| `hk_setup`, `hk_meta` | Setup state; instance secret used for keyed hashes. |
| `hk_migrations` | Applied migrations. |

Effective permissions = (permissions of all the person's roles + allows) − denies. Deny wins.

Modules own their own tables, prefixed with the module id (for example `notes_note`). Their foreign keys to `hk_person` say `ON DELETE CASCADE` or `ON DELETE SET NULL`, so module data stays consistent once people can be deleted. Module migrations are recorded as `<module id>/<migration id>`; the framework's own use the reserved prefix `hk/`.

## Security model

**Trust.** Modules are trusted server code chosen by the deployer. Apps are trusted static code, but they display data that family members write, and they run on the same origin as the admin section and every API. The measures below are designed with that in mind.

**Invites.** An invite is a 256-bit random token in a URL, valid for 7 days by default (1 to 30), single use, and only one live invite per person. Opening the link never uses it up (link previews and scanners are harmless); only pressing **Join** does. Redemption is atomic, so two simultaneous clicks create one session. Only a hash of the token is stored. The join page uses the icon, name and colours of the person's app, and its greeting text or `join.html` template (served with a policy that allows no script), and says so when the device is currently signed in as someone else; its link preview tags name the app but not the person, unless the app sets `previewName`; joining replaces that device's previous session. Stored request logs would record invite links, so the default configuration turns them off (`invocation_logs: false`) and keeps only the Worker's own log lines. Live logs (`wrangler tail`, the dashboard's live view), tracing if turned on, zone analytics and firewall events still show request paths, visible only to the Cloudflare account; treat an invite link seen there as used and revoke it. Anyone with access to the Cloudflare account can read the database and the logs, so keep that access with the owner.

**Sessions.** A 256-bit token in a `__Host-hk_session` cookie (`HttpOnly`, `Secure`, `SameSite=Lax`, 400 days, renewed at most once a day while in use). Only its hash is stored. Each device has its own session that the admin can label and revoke. Signing out, any response that removes a revoked or expired session cookie, and a join or pairing that replaces a session on the device, ask the browser to clear the site's caches and storage (`Clear-Site-Data: "cache", "storage"`); apps also key their own stored data by person id, because not every browser honours that header.

**Single admin.** Exactly one person holds the `admin` permission. Every change that could give it to a second person (a role gaining it, assigning such a role, an allow override) or take it from the last holder (removing the role or the permission, a deny override, disabling the person) is checked first and refused with `single_admin` (409).

**Admin step-up.** The admin signs in like everyone else, plus a passkey. Admin API calls need both the cookie and a step-up token that the admin page receives after a passkey confirmation and keeps in that browser tab only. The token is valid for 15 minutes, extended while the admin is active, for at most 12 hours. Because app pages never see this token, a script in an app can't use the admin's rights. Admin pages are only served to the admin and are isolated from other windows. The token is sent as the `X-HK-Stepup` header and only its hash is stored; one token per session exists at a time, so the newest admin tab wins. Activity extends it at most once a minute. Adding a passkey needs a confirmation from the last five minutes. Every admin action only works from the admin page: that page is served only to top-level navigations (judged by the browser's Fetch Metadata headers), never inside a frame, and carries a per-session value in `<meta name="hk-admin-page">` that every admin API call, the passkey confirmation included, must send in `X-HK-Admin-Page`. It is checked before anything is written. A script in an app page can't load or read the admin page, so it can't act as the admin with the cookie, nor with a step-up token it somehow found (for example in a page restored from the back/forward cache, which the boot script also clears). A pairing code for the admin also needs the page value and a confirmed step-up, because it would sign in another device as the admin. The admin API never revokes the session making the call, and "sign out all devices" on the admin's own page keeps the current one, so the admin can't lock themselves out by accident. A successful step-up also clears expired rows (challenges, used or expired pairing codes, rate counters, sessions and invites that ended more than 30 days ago) and trims the audit log to the newest 10 000 rows.

**View as.** The admin can view the app as another person to check what they see. While it is on, the admin's session is read-only: every write request outside the admin API is refused, whatever the state of the step-up, until the admin stops viewing. Signing out is refused too (`view_as_read_only`). The admin opens the app through a link in a separate tab (without an opener), which shows a banner with a link back to the admin section. Pages served during view-as carry `X-Hk-View-As: 1` and `data-view-as="1"`. The viewed tab runs code that shows another person's data, so it gets no power at all: only the admin page can end view-as. View-as ends:

- from the admin section (`DELETE /api/admin/view-as`), which keeps the step-up;
- from the step-up screen of the admin section (`POST /api/me/view-as/exit`, which needs the admin page value but no step-up);
- when the viewed person is disabled, or when the admin starts viewing someone else.

The banner checks again when the tab becomes visible and reloads the page as the admin once view-as has ended. While view-as is on, the passkey confirmation is refused. Start and end are logged.

**Residual risks.** Browsers without Fetch Metadata (Safari before 16.4) can't be told apart from navigations, so there the admin page, and with it the page value, is served to any same-origin request. Any same-origin script still acts with the cookie of the tab it runs in: in the admin's own app (not while viewing someone else's, which is read-only) it can read and change the admin's app data, call module routes as the admin and sign that device out, but not use the admin API, end view-as or create a pairing code for the admin. In anyone else's app such a script can create a pairing code and so sign in another device as that person; every pairing code is recorded in the audit log (`pair.create`), which is how misuse shows up. A separate admin hostname would remove that and may come later.

**CSRF.** Every request that changes something must carry an `Origin` header equal to the site's own origin. JSON APIs require `Content-Type: application/json` and limit bodies to 64 KB.

**Pairing (iPhone).** On iPhone, an app installed from Safari doesn't share Safari's cookies. A signed-in person can create an 8-digit pairing code (valid 10 minutes, single use, at most 3 per hour) and type it into the installed app to sign it in. The screen warns never to read the code out or send it to anyone. The installed app shows a code field on its welcome page and sends the code to `POST /pair`; the device that held another session (if any) loses it. Wrong guesses are rate limited per network (10 an hour per IPv4 address or IPv6 /64), and once 50 wrong guesses arrive in an hour overall, all open codes are cancelled instead of pausing pairing. Each attempt takes its slot in the counter before the code is checked, in one statement with the limit check (a right code gives it back), so parallel requests can't get past a limit, and an attempt over the limit writes nothing. Client addresses come from the platform (`CF-Connecting-IP` on Cloudflare); outside Cloudflare, for example under `wrangler dev` on your own machine, they are not trustworthy.

**First-run setup.** A fresh install is locked behind a setup code: either one the deployer chose (`SETUP_CODE`) or a generated one written to the Worker logs. Setup creates the admin and registers their passkey. If the admin loses their passkeys, setup can be reopened with a database command; recovery uses a new generated code, removes the old passkeys and other admin sessions, and cancels the admin's unused invites and pairing codes.

The setup page asks for the code, then the admin's name, then creates a passkey. Each setup call carries the code again. A `SETUP_CODE` shorter than 12 characters counts as unset, and the setup page says so. The generated code (12 Crockford base32 characters) is created inside the database, so racing first requests agree on it, and logged on every visit to `/setup`. Codes are compared as keyed hashes in constant time and never stored in logs, rate counters or the audit log. Wrong codes are limited per IP (10 an hour), counted the same way as pairing attempts, so parallel requests can't get past the limits. The first time wrong guesses at a chosen code reach 100 in an hour across all addresses, the chosen `SETUP_CODE` is retired for good and the generated code applies from then on; there is no global lock, so a burst of guesses can't keep the real deployer out, and a human-chosen code gets about 100 guesses in total, not 100 every hour. Completion uses one claim so two racing completions create one admin.

**Headers.** Framework pages use a strict Content Security Policy. App pages get a baseline policy that keeps WebAssembly apps working (`object-src 'none'; base-uri 'self'; frame-ancestors 'none'`). API responses are never cached and can't be rendered as active content. Static files (app files and framework files, served without the Worker) get `nosniff`, `X-Frame-Options: DENY` and the same baseline policy through a `_headers` file the build writes to the asset root. The Cloudflare adapter redirects plain HTTP reads on any non-loopback host to HTTPS and refuses other plain HTTP requests, so an invite is never redeemed over an unencrypted connection; the Node adapter leaves this to its TLS proxy, because behind one every request arrives as `http:`.

**Audit.** Admin actions, invite and pairing use, step-up attempts, view-as and setup are recorded. The admin section shows each entry as a sentence, with people, roles and devices by name.

## Service worker

Housekey owns the only service worker, at `/sw.js` with scope `/`. Apps must not register their own.

- Framework files (`/_hk/*`) are precached; the build fails if anything under `/admin/` would be.
- Page navigations to `/` and `/apps/*` are network-first with a 4-second timeout. The page cache holds one entry per app (`/apps/<id>/`, whatever the path or query) plus `/`, and only app pages: framework pages such as the welcome page are never cached, nor are pages of an admin viewing as someone. Offline, the app's entry is shown; without one, the cached `/` page when it serves the same app; otherwise a translated offline page. Pages loaded before the service worker took control are cached on the next online launch.
- App files are network-first (so an updated app usually gets the new files; on a very slow network old and new can mix until the next reload), cached for offline use with a size cap.
- API, admin, join, pairing and setup requests bypass the service worker entirely, so they are never cached and admin navigations keep their real Fetch Metadata.
- When a person's app or app version changes, the toolkit clears the app caches and reloads, when the app is opened or brought back to the foreground.

## Migrations

Migrations run automatically on the first request in each Worker instance, and on Node when the server starts. There is no separate migration step, so a one-click deploy and local development behave the same.

- Framework migrations are generated from the schema and shipped inside the Worker. Module migrations follow.
- Each migration is applied atomically together with its record in `hk_migrations`. If two instances race, one wins and the other moves on.
- Migrations are forward-only and must stay compatible with the previous release, because old and new code briefly run side by side during a deploy (add first, remove in a later release; new columns are nullable or have a default).
- Framework migrations ship in `@housekey/core`. All `@housekey` packages share one version and require each other at exactly that version, so an instance's framework schema always belongs to one release.
- Every change to existing data is made by a migration, never by code that fixes rows later. So whatever path an instance takes through the releases, it ends up with the same schema. Migrations add no new constraints, unique indexes, triggers or restricting foreign keys on data the previous release writes, and new code handles rows without the new values.

What this promises when updating:

- **Skipping releases** (from 0.1 straight to 0.4) is supported. All migrations that are not recorded yet run in order on the first start. Compatibility during the deploy itself is only promised with the previous release: on Cloudflare, where old and new Workers overlap for a few seconds, requests that the old code still serves in that time can fail if a release in between removed something it uses. The Node server is replaced, not overlapped, so there this doesn't arise. A release that must not be skipped says so in `CHANGELOG.md` under **What you need to do**.
- **Going back one release** (reverting an update, starting an older image) is supported. The older code ignores migrations it doesn't know: they stay applied and recorded, nothing is undone, and when the newer release comes back nothing runs twice. Because each release is compatible with the one before, the older code works on the newer schema. Data that the newer release keeps in its new columns or tables is left alone by the older code, so it can be out of date when you update again. Going back past a release that fixed a security problem (a `Security` entry in `CHANGELOG.md`) brings that problem back, and protections that the newer release keeps in new columns or tables are not enforced by the older code.
- **Going back more than one release** is not supported: a newer migration may have removed something the older code needs. Restore the backup made before the update instead (on Cloudflare, D1 Time Travel restores the database to a point in time).
- **Modules** keep their own versions. Their migrations are recorded per module (`notes/0001_init`), so it doesn't matter which Housekey release was running when a module added one, and a module that is removed and added again continues where it was. The same rules apply to each module's own releases: forward-only, compatible with the module's previous release. The framework tables a module may use (`hk_person`'s `id`, `name` and `disabledAt`) stay stable across releases.

## Live updates

Apps subscribe to module topics over one WebSocket per page (protocol in the [app contract](app-contract.md#live-updates), module side in the [module contract](module-contract.md#live-updates)).

- **The hub** is one platform-neutral class in the core. It keeps the subscriptions, the kept values of sources, the permission checks (on subscribe, and again for every message and for every `to` recipient), the limits (8 sockets per session, 32 topics per socket, 4 KB and 20 frames per 10 seconds from the browser, 64 subscriptions per socket per minute, 64 KB per message, 2,000 kept values per topic, and at most 1 MB waiting for a browser that doesn't read, where the platform tells), and the lifecycle of module sources (started on the first subscriber, stopped 60 seconds after the last one, restarted with backoff). It sees sockets only through a small interface (send, close, an attachment holding the socket's state, and optionally the bytes waiting and the time of the last ping the platform answered), so it runs unchanged on both platforms. A source's `publish` and `forget` never throw, because sources call them from event listeners, where an exception escapes the source and would stop a Node server.
- **The upgrade** goes through the core like any request: the session (401 without one), an `Origin` equal to the instance's (403 otherwise; a handshake is a GET, which the general Origin check lets through), then the adapter's `platform.live.accept(request, identity)`. The identity is the person the session views, as for `/api/me`, with their permissions; a socket can't write. The header middleware passes the `101` response through untouched.
- **Access changes**: after every successful write under `/api/admin/` and `/api/me/` (roles, people, sessions, sign-out, view-as) the core asks the hub, through `waitUntil`, to close every socket with `4000`; clients reconnect at once and are checked again. So does joining or pairing a device that replaces its earlier session. An upgrade checked just before such a reset can reach the hub just after it; the identity carries the time its check started, and the hub sends a socket checked before its latest reset away with `4000` too (on Cloudflare with a margin of 2 seconds, as the Worker and the object have their own clocks). The upgrade itself doesn't renew the session, because a `101` can't carry the renewed cookie; the next normal request does. Changes made by hand in SQL are covered by a maximum socket age of 24 hours, the session's expiry checked before each send, and a periodic check of the sessions behind open sockets (every 5 minutes on Cloudflare, every 30 seconds on Node), which closes those that were revoked or whose person was disabled with `4401`.
- **Cloudflare**: one SQLite-backed Durable Object per instance, `HousekeyLive`, reached by `idFromName('live')` on the `HK_LIVE` binding. It stores nothing; SQLite-backed is the only kind the free plan allows. `createWorker` records its options in the package's scope and the object reads the modules from there, because the Worker entry is evaluated in the object's isolate too. The Worker checks the session and forwards the upgrade with the identity in an internal header, which it removes from every incoming request; the object is not reachable from outside. Publishes and resets go to the object over RPC. Browser sockets use the Hibernation API with the hub's state in each socket's attachment, and `ping` is answered with `pong` without waking the object. Because the object never pings browsers itself, a socket whose browser hasn't pinged for 90 seconds counts as dead: it is dropped when its session opens another socket and by the alarm. A running source keeps the object awake; while browser sockets exist, an alarm every 5 minutes and the object's start-up restart any wanted source that isn't running. Without the binding, `/api/hk/live` answers 503 `live_unavailable`, `publish` does nothing, and the Worker logs it once.
- **Node**: the hub runs in the server process. The server's `upgrade` event for `/api/hk/live` with `Upgrade: websocket` becomes a `Request` that goes through `app.fetch` (any other upgrade gets a 400); the upgrade is completed with `ws` only when the core accepts it, and otherwise the core's response is written to the socket. Protocol pings go out every 30 seconds (a socket that didn't answer the previous one is cut), a socket with more than 1 MB waiting to be sent is closed with `4429`, and shutdown closes every socket with `1001`.

## Adapters

The core takes a small set of ports: a database (Drizzle plus a batch function), a static-asset fetcher, and per-request platform details (client IP, a way to run work after the response, and live updates: `accept`, `publish` and `reset`).

- **Cloudflare** (v1): Workers, static assets and D1, within the free plan. One batched database read per signed-in request.
- **Node / Docker**: `packages/node` runs the same core in one Node process (22.19 or later), bundled with esbuild into `dist/server/server.mjs`, which needs no `node_modules` at runtime. The starter's `Dockerfile` builds an image with only that bundle and `dist/assets`, running as a non-root user.
  - **Database:** one SQLite file through `node:sqlite` (`DATABASE_PATH`, `/data/housekey.db` in the image), in WAL mode with foreign keys on, a 10-second busy timeout, and batches in `BEGIN IMMEDIATE` transactions, so they are atomic as on D1. New files and folders are readable by the server's user only. Two processes starting on one file both migrate safely, but serving from two at once is not supported: one container per database file.
  - **Static files:** a small server that mirrors Cloudflare's asset rules (exact files only, `_headers` applied, strong ETags, `must-revalidate`, no directory or 404 pages). It is the core's assets port, so every request, static files included, passes through the core: before setup, static files outside `/_hk/` answer 503 like every other path.
  - **Public address:** `PUBLIC_ORIGIN` (an `https://` origin) is required. The server rebuilds every request URL from it and never from `Host` or `X-Forwarded-*` headers, so the Origin check, cookies and passkeys work behind a TLS proxy that speaks plain HTTP to Housekey. `HOUSEKEY_INSECURE_LOCAL=1` is a development mode on `http://localhost` only.
  - **Client address:** the socket address, unless that address is listed in `TRUSTED_PROXIES` (addresses or CIDR ranges); then `X-Forwarded-For` is read from the right, skipping trusted hops, and the first untrusted hop is the client. Without it, every visitor behind the proxy shares one rate-limit counter. The compose example gives Caddy a fixed address on a small network of its own and trusts exactly that address, rather than a broad private range that would also include Docker's gateway.
  - **Shutdown:** on SIGTERM or SIGINT the server stops accepting connections, lets requests in flight finish for up to 8 seconds, waits briefly for background work, and closes the database. A second signal during shutdown ends the process at once. Idle keep-alive connections stay open for 125 seconds, longer than reverse proxies keep them (Caddy: 2 minutes), so the proxy never sends a request on a connection Housekey is just closing.
  - **Differences from Cloudflare:** the `Host` header is not checked against `PUBLIC_ORIGIN`, so keep Housekey's port private and let only the proxy reach it; there are no partial (`Range`) responses for static files; responses are not compressed (the proxy does that, for example Caddy's `encode`); plain HTTP is neither redirected nor refused, which is the proxy's job; and the core remembers that setup is complete for the life of the process, so after recovery SQL the process must be restarted.
