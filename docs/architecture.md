# Architecture

> Housekey is under construction. This document describes the v1 design.
>
> **Built so far:** `packages/core` (database schema and self-running migrations, people, roles and permissions, invites and the join page, sessions with sliding renewal, `/api/me`, sign-out, CSRF and header rules, the first-run setup gate with a placeholder setup page, app documents and manifests, pairing codes with rate limits, audit records, English and Dutch texts), `packages/cloudflare` (the Worker entry and D1 adapter), `packages/build` (app validation, entry-page processing, asset assembly, the service worker) and `packages/client` (the toolkit and boot script). **Planned:** the admin section, passkeys, the setup flow, view-as, modules, the example notes app and the deploy button. Until the admin section exists, people and app assignments come from `npm run seed:local`.

## Components

| Package | Role |
|---|---|
| `packages/core` (`@housekey/core`) | The portable core: HTTP routing (Hono), database schema (Drizzle, SQLite dialect), migrations runner, services (people, roles, invites, sessions, passkeys, audit), server-rendered pages, translations. Uses only web-standard APIs: no Cloudflare or Node imports. |
| `packages/cloudflare` | The Cloudflare adapter: turns the core into a Worker, connects D1 and the static assets binding. |
| `packages/client` (`@housekey/client`) | The browser toolkit for apps. Also served as `/_hk/client.js`. |
| `packages/admin-ui` | The admin single-page app (Preact). |
| `packages/build` | The build CLI (Node): validates apps, processes their entry pages, writes the generated app registry, assembles static assets, builds the service worker. |
| `examples/` | An example module and an example app (notes). |

An instance (your deployment) consists of:

- `housekey.apps.json`: which app folders to include (data only), for example `{ "apps": ["apps/notes"] }`. The build reads it and generates `src/generated/registry.ts` (not committed; `npm run build`, `dev`, `test` and `typecheck` regenerate it).
- `src/worker.ts`: the Worker entry, which lists the modules to load.
- `wrangler.jsonc`: Cloudflare configuration (D1 database, static assets).

The core never imports a specific app or module. The instance passes them in.

## Request flow

1. Static files (app files under `/apps/<id>/`, framework files under `/_hk/`, the service worker `/sw.js`) are served by Cloudflare's asset layer without running the Worker.
2. Everything else reaches the Worker: `/`, `/join/*`, `/pair`, `/setup`, `/manifest/*`, `/api/*`, `/admin*`, and any path under `/apps/*` that has no matching file.
3. On the first request in a fresh Worker instance, pending database migrations are applied.
4. The Worker resolves the session cookie with a single batched database query (session, person, roles, permission overrides).
5. Depending on the path:
   - `GET /` returns the person's app entry page, the welcome page (no session), or redirects to `/setup` (fresh install).
   - `/api/me` returns who is signed in.
   - `/api/<module>/...` checks the route's permission and calls the module.
   - `/api/admin/...` requires the admin permission and a step-up token.

## Build

`npm run build` runs the build CLI (`packages/build`). For each app folder listed in `housekey.apps.json` it:

1. validates `app.json` strictly and checks the icons;
2. processes `index.html` with an HTML parser (base URL, manifest link, theme colour, Apple tags, runtime placeholder, boot script) and stores the result in the generated registry, together with the manifest fields and a version hash of the whole folder;
3. copies every other file to `dist/assets/apps/<id>/` (skipping `*.br`/`*.gz` files that have an uncompressed copy; any file over 25 MiB or more than 20 000 asset files in total fail the build);
4. writes `/_hk/theme/<id>.css` with the app's colours for the join page.

It then adds the framework files under `/_hk/` (stylesheet, icon, `boot.js`, `client.js`, the offline page) and builds `/sw.js` with Workbox. `npm run build:registry` only writes the registry, which is enough for type checking.

### Serving an app

When an app is built, its `index.html` is processed once: the framework sets `<base href="/apps/<id>/">`, adds the manifest link, theme colour, Apple home-screen tags and the framework boot script (`/_hk/boot.js`). At request time the Worker only fills in a small runtime tag (locale, view-as flag).

The entry page is returned only for page navigations, at `/` or at a path under `/apps/<assigned-id>/` that is not a file. Other requests for missing files get a JSON 404, so a missing script never receives HTML by mistake. Navigating to another person's app redirects to `/`.

The boot script registers the service worker and, when the page was opened at `/`, rewrites the visible URL to `/apps/<id>/` so client-side routers (including Blazor's) work under their base path. The installed app still starts at `/`.

The runtime tag is `<meta name="hk-runtime" data-locale="…" data-view-as="0|1">`. App documents are sent with `Cache-Control: no-store`, `Vary: Cookie`, `X-Frame-Options: DENY` and a baseline Content Security Policy.

Every app gets a cookie-free manifest at `/manifest/<id>.webmanifest`. All app manifests share `id: "/"` and `start_url: "/"`, so a person who is moved to a different app keeps the same installed icon (on iPhone, re-adding to the home screen updates its name and icon).

## Data model

All framework tables are prefixed `hk_`. Times are milliseconds since the epoch.

| Table | Holds |
|---|---|
| `hk_person` | Display name, assigned app id, settings (JSON), disabled time. People are disabled, not deleted, in v1. |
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

Modules own their own tables, prefixed with the module id (for example `notes_note`).

## Security model

**Trust.** Modules are trusted server code chosen by the deployer. Apps are trusted static code, but they display data that family members write, and they run on the same origin as the admin section and every API. The measures below are designed with that in mind.

**Invites.** An invite is a 256-bit random token in a URL, valid for 7 days by default (1 to 30), single use, and only one live invite per person. Opening the link never uses it up (link previews and scanners are harmless); only pressing **Join** does. Redemption is atomic, so two simultaneous clicks create one session. Only a hash of the token is stored. The join page uses the colours of the person's app and says so when the device is currently signed in as someone else; joining replaces that device's previous session. Server logs record request URLs, including invite links, so log access should stay with the owner.

**Sessions.** A 256-bit token in a `__Host-hk_session` cookie (`HttpOnly`, `Secure`, `SameSite=Lax`, 400 days, renewed at most once a day while in use). Only its hash is stored. Each device has its own session that the admin can label and revoke. Signing out clears the browser's caches for the site.

**Admin step-up.** The admin signs in like everyone else, plus a passkey. Admin API calls need both the cookie and a step-up token that the admin page receives after a passkey confirmation and keeps in that browser tab only. The token is valid for 15 minutes, extended while the admin is active, for at most 12 hours. Because app pages never see this token, a script in an app can't use the admin's rights. Admin pages are only served to the admin and are isolated from other windows.

**View as.** The admin can view the app as another person to check what they see. This is read-only: while active, every write request outside the admin API is refused. It opens in a separate tab with a visible banner, ends when step-up expires, and is logged.

**CSRF.** Every request that changes something must carry an `Origin` header equal to the site's own origin. JSON APIs require `Content-Type: application/json` and limit bodies to 64 KB.

**Pairing (iPhone).** On iPhone, an app installed from Safari doesn't share Safari's cookies. A signed-in person can create an 8-digit pairing code (valid 10 minutes, single use, at most 3 per hour) and type it into the installed app to sign it in. The screen warns never to read the code out or send it to anyone. The installed app shows a code field on its welcome page and sends the code to `POST /pair`; the device that held another session (if any) loses it. Wrong guesses are rate limited per network (10 an hour per IPv4 address or IPv6 /64), and once 50 wrong guesses arrive in an hour overall, all open codes are cancelled instead of pausing pairing. The limiter only writes while under a limit. Client addresses come from the platform (`CF-Connecting-IP` on Cloudflare); outside Cloudflare, for example under `wrangler dev` on your own machine, they are not trustworthy.

**First-run setup.** A fresh install is locked behind a setup code: either one the deployer chose (`SETUP_CODE`) or a generated one written to the Worker logs. Setup creates the admin and registers their passkey. If the admin loses their passkeys, setup can be reopened with a database command; recovery uses a new generated code and removes the old passkeys and other admin sessions.

**Headers.** Framework pages use a strict Content Security Policy. App pages get a baseline policy that keeps WebAssembly apps working (`object-src 'none'; base-uri 'self'; frame-ancestors 'none'`). API responses are never cached and can't be rendered as active content.

**Audit.** Admin actions, invite and pairing use, step-up attempts, view-as and setup are recorded.

## Service worker

Housekey owns the only service worker, at `/sw.js` with scope `/`. Apps must not register their own.

- Framework files (`/_hk/*`) are precached; the build fails if anything under `/admin/` would be.
- Page navigations to `/` and `/apps/*` are network-first with a 4-second timeout. The page cache holds one entry per app (`/apps/<id>/`, whatever the path or query) plus `/`, and only app pages: framework pages such as the welcome page are never cached, nor are pages of an admin viewing as someone. Offline, the app's entry is shown; without one, the cached `/` page when it serves the same app; otherwise a translated offline page. Pages loaded before the service worker took control are cached on the next online launch.
- App files are network-first (so an updated app usually gets the new files; on a very slow network old and new can mix until the next reload), cached for offline use with a size cap.
- API, admin, join, pairing and setup requests are never cached.
- When a person's assigned app or app version changes, the toolkit clears the app caches and reloads, when the app is opened or brought back to the foreground.

## Migrations

Migrations run automatically on the first request in each Worker instance. There is no separate migration step, so a one-click deploy and local development behave the same.

- Framework migrations are generated from the schema and shipped inside the Worker. Module migrations follow.
- Each migration is applied atomically together with its record in `hk_migrations`. If two instances race, one wins and the other moves on.
- Migrations are forward-only and must stay compatible with the previous release, because old and new code briefly run side by side during a deploy (add first, remove in a later release).

## Adapters

The core takes a small set of ports: a database (Drizzle plus a batch function), a static-asset fetcher, and per-request platform details (client IP, a way to run work after the response).

- **Cloudflare** (v1): Workers, static assets and D1, within the free plan. One batched database read per signed-in request.
- **Node / Docker** (planned, after v1): the same core on Node with SQLite (libsql) and a static file server.
