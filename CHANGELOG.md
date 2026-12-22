# Changelog

All notable changes to the Housekey packages (`@housekey/*` on npm) are listed here. All packages share one version number and are released together, so this file covers all of them.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0, a new minor version (0.x.0) may contain breaking changes; a patch version (0.x.y) never does. A version that needs something from you, beyond installing it, says so under **What you need to do**.

## [Unreleased]

The first release.

### Added

- **One app for the whole household.** An instance serves an app on your own domain, and the app adapts to the person who is signed in: their name, their permissions and their own settings. An instance can also serve several apps, with the admin choosing who gets which.
- **Sign-in without passwords.** Family members join with a single-use invite link and stay signed in on that device for 400 days, renewed while in use. Opening a used link again leads back into the app on a device signed in as that person, and tells a signed-out device that it was used (for 400 days after joining). On iPhone, a short pairing code moves the sign-in into the installed home-screen app.
- **Admin section** with passkeys: people, invites, devices, roles and permissions, per-person settings, an audit log and "view as" to see the app as someone else, read-only. Every admin action needs a recent passkey confirmation. A setup code protects a new instance until the admin is set up, and recovery reopens setup when the admin has lost every passkey.
- **Apps** are folders of static files (plain HTML, Vite, Blazor WebAssembly, ...) with a standard web app manifest, so they install to the home screen with their own name, icon and colours. They can bring their own invite and welcome pages, and an invite link shared in a chat shows a preview with the app's name and icon.
- **Modules** add API routes, database tables, permissions and secrets in TypeScript. Their migration SQL is checked when the instance starts, and pending migrations are applied automatically after an update. The build stops when a module imports something that exists only on Cloudflare or only on Node. A module can live in the instance or in a repository of its own, installed from npm or git, and can also run as its own service in any language (a remote module), reached through a signed, short-lived token. `isLocalAddress` lets a module that connects to an address the owner gives accept plain `http:` only on the home network, as remote modules do.
- **Live updates.** A module declares topics and publishes changes to them, from its routes (`c.publish`, optionally to named people) or from a source that runs while someone is subscribed, for example a connection to another service. Apps subscribe with `live.subscribe` in `@housekey/client` over one WebSocket per page, which reconnects by itself and is checked again after every access change. On Cloudflare it runs in one Durable Object per instance (`HousekeyLive`, in the starter's `wrangler.jsonc`), on Node in the server process. The notes example shows a note added on one device on the person's other devices.
- **Routes for other systems.** A module route can be guarded by one of the module's secrets instead of a permission, so a Home Assistant automation, a webhook or an iPhone Shortcut can call it with `Authorization: Bearer <value>`: compared in constant time, a random value of at least 32 characters, and rate limited per secret and address. A secret can be optional, so a module works without the feature it enables.
- **Scheduled jobs.** A module can run code every few minutes or daily at a set time, in the household's time zone (taken from the admin's browser at setup, or the `TIMEZONE` setting). Each job runs once per due time, also with several servers, and never makes up missed runs after downtime. On Cloudflare a cron trigger in the starter's `wrangler.jsonc` runs them; on Node a timer.
- **Notifications.** A module sends a notification to people's phones and computers with `notify`, from a route, a route for other systems, a job or a live source, to the holders of a permission or to named people. Each device turns them on in the app (`push` in the toolkit); on iPhone and iPad they work in the home-screen app. It uses standard Web Push (RFC 8291 encryption, RFC 8292 VAPID signing) on Web Crypto without a dependency, sends only to the browsers' push services, and is capped at 30 per person per module per hour. The admin's device list shows which devices receive them.
- **Works offline**: a service worker keeps apps available without a connection.
- **Two ways to run it**: on the Cloudflare free plan (Workers, static assets and D1) or on your own machine with Node and a SQLite file, for example with Docker. The same core runs on both.
- **English and Dutch** interface texts.
- **A starter repository** ([housekey-starter](https://github.com/UseHousekey/housekey-starter)) to begin an instance from, with a Deploy to Cloudflare button, Docker files, an example app to change or replace (Full house: everyone in the household has a window in a 3D house that lights up when they join, with a question of the day, live updates and opt-in notifications), and Dependabot pull requests for updates.
- **Packages**:
  - `@housekey/core`: the framework, independent of where it runs.
  - `@housekey/cloudflare` and `@housekey/node`: run the core on Cloudflare Workers or on Node.
  - `@housekey/build`: the `housekey-build` command, which checks apps and modules, assembles the static files and bundles the Node server. `housekey-build update` updates every Housekey package of an instance together, and the Cloudflare build stops when `wrangler.jsonc` lacks a path the installed version must handle itself.
  - `@housekey/client`: the JavaScript toolkit for apps.
  - `@housekey/admin-ui`: the admin section.
  - `@housekey/testing`: helpers for testing a module on Node with an in-memory SQLite database, including live updates, routes guarded by a secret, scheduled jobs and notifications.
  - `@housekey/create`: `npm create @housekey@latest my-housekey` makes a new instance from the starter, for the same Housekey version. `--template home-assistant` starts from the template of the Home Assistant module instead, at its latest release.

[unreleased]: https://github.com/UseHousekey/housekey/commits/main
