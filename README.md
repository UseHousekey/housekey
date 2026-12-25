# Housekey

**AI makes apps easy to build. Housekey makes them easy to share** with the people you choose.

Housekey is an open-source framework that puts your web app on the phones of the people you choose, from your household to a customer, on your own address: they open a single-use invite link, tap **Join**, stay signed in and add the app to their home screen, with no password and no app store. Everyone gets **one app that adapts to them**, with what they may do checked on the server, while your app and its data stay on your own Cloudflare account or your own machine.

![Full house, the starter's example app, on two phones in the evening: a 3D house with a lit window for each of Alice, Bob and Grandma, each with their own thing in it. Alice, the admin, has answered today's question and reads her answer and Bob's. Grandma uses simple mode: larger text, an answer field and one large Answer button; the two other answers wait until she gives hers.](docs/images/hero.webp)

*Full house, the app the [starter](https://github.com/UseHousekey/housekey-starter) comes with: everyone has a window in one house, and everyone answers one question a day.*

> **Status: 0.1, the first public release.** Expect changes before 1.0; the [changelog](https://github.com/UseHousekey/housekey/blob/main/CHANGELOG.md) says what each version changes and what you need to do.

**Want a Housekey of your own?** You don't need this repository: start from the [Housekey starter](https://github.com/UseHousekey/housekey-starter), as described under [Get your own Housekey](#get-your-own-housekey). This repository holds the framework itself, for people who want to see how it works or help build it.

## Features

- **One app, fitted to each person.** Opening `https://your-domain/` shows your app, and the app shapes itself to who is signed in: Grandma gets large text and only the buttons she needs, Bob also sees the shopping list he may edit. Need more than that? An instance can also serve [several apps](docs/app-contract.md#several-apps-advanced), with the admin choosing who gets which.
- **No passwords for the people you invite.** The admin sends a single-use invite link. Opening it and tapping **Join** signs the device in for 400 days (renewed while in use).
- **Installable.** The app has its own web app manifest, icon and theme colour, so it installs as a proper home-screen app. No app store means no store developer account, no store review, and updates go live when you deploy. On iPhone, Safari takes the sign-in along into the installed app; where it doesn't (older iOS, or an app added before joining), a short pairing code signs it in.
- **Roles and permissions, checked on the server.** The admin defines roles as bundles of permissions and can allow or deny single permissions per person. Housekey checks them before a module's code runs, so a hidden button is never the only protection.
- **You stay in control.** The admin can view the app as another person (read-only) to check what they see, sign out a single device, and disable or delete a person. Deleting someone removes their devices, invites and the data modules keep for them.
- **Live updates and notifications.** Modules can send push notifications to the people with a given permission, also to the app on an iPhone's home screen, and a change reaches every open app at once, without a reload. See [Live updates](docs/module-contract.md#live-updates) and [Notifications](docs/module-contract.md#notifications).
- **Home Assistant module.** [`@housekey/home-assistant`](https://github.com/UseHousekey/housekey-home-assistant) shares the devices you label with the people you choose, with live states, an allowlist of actions, a separate permission for unlocking doors and notifications from your automations. Family members need no Home Assistant account.
- **Apps in any language.** An app is a folder of static files (plain HTML, a Vite build, Blazor WebAssembly, ...), written by hand or with an AI coding tool: Housekey doesn't make the app, it shares it. Apps talk to the server through a small JSON API and an optional JavaScript toolkit. Name, icon and colours come from the app's standard [web app manifest](docs/app-contract.md#the-web-app-manifest).
- **Server logic in modules.** Modules are TypeScript packages that add API routes, database tables and permissions. Shared or personal data, such as a shopping list or a to-do list, needs a module; an AI coding tool can write one. This repository has a small notes module and a matching notes app (Vite, TypeScript) as a code example; the starter comes with a larger one, Full house. Modules can declare [secrets](docs/module-contract.md#secrets), such as an access token, and see the [client IP](docs/module-contract.md#client-ip) for coarse checks. A module can live in your instance or in a repository of its own and be [installed from npm or git](docs/module-contract.md#a-module-in-its-own-repository).
- **Your own join and welcome pages.** An app can set the greeting and image on its invite page and the look of the public welcome page, or bring its own templates. An invite link shared in a chat shows a preview with the app's name and icon, without the person's name. See [Join page](docs/app-contract.md#join-page).
- **Jobs and calls from other systems.** A module can [run jobs](docs/module-contract.md#scheduled-jobs) every few minutes or daily at a set time, and offer a route [protected by a secret](docs/module-contract.md#routes-protected-by-a-secret), so a home automation or another service can call it. The Home Assistant module uses all of this.
- **Remote modules.** A module can also run as its own service, in any language or on a computer at home. Housekey checks the person's permission and forwards the request with a short-lived signed token. See [Remote modules](docs/module-contract.md#remote-modules).
- **Admin section with passkeys.** One admin manages people, invites, devices, roles and per-person settings. Admin actions require a recent passkey confirmation.
- **Works offline.** A framework-owned service worker keeps apps available when the connection drops.
- **Runs on the Cloudflare free plan** (Workers, static assets and D1), **or on your own machine with Docker** (Node and a SQLite file). The same core runs on both.
- **Updates from npm.** The framework comes as `@housekey/*` packages, so your own repository holds only your apps, modules and settings. A weekly pull request, or one command, brings in a new version.
- **English and Dutch** interface, with room for more translations.

## What it looks like

**Setup.** The first visit asks for the setup code, then creates a passkey for the admin. No password.

![The setup page in two steps: first the setup code, then your name and a button to create a passkey](docs/images/setup.webp)

**People and invites.** The admin adds people, gives them roles and creates their invite link.

![The admin section on a computer: Grandma's page with her name and status, the tabs Overview, Devices, Access and Advanced, and on Devices a fresh invite link to copy](docs/images/admin-person-desktop.webp)

**Joining.** The person opens the link on their phone and taps **Join**. On an iPhone, the app added to the home screen after joining opens signed in; one that starts signed out asks for a pairing code.

<p>
<img src="docs/images/join-phone.webp" width="240" alt="The join page on a phone: the Full house icon and name, a picture of the house, &quot;Your window is ready, Grandma. Join, and your light comes on.&quot;, a short explanation and a Join button">
&nbsp;
<img src="docs/images/pairing.webp" width="520" alt="Pairing an iPhone in two steps: in Safari, Full house shows an eight-digit pairing code in the framework's dialog; the app on the home screen asks for that code">
</p>

**Changing the app.** Housekey doesn't build or change your app; your AI coding tool or your own hands do, in your copy of the code, and the next deploy gives everyone the new version. Full house shows the admin a few prompts to start from.

<img src="docs/images/make-it-yours.webp" width="340" alt="Make it yours in Full house's menu, which only the admin sees: &quot;AI makes apps easy to build&quot;, a prompt goes into the AI coding tool you use on your copy of the project, and pushing the change gives everyone the new version. Below, prompt cards: Another building, opened to a prompt that turns the house into a lighthouse, with a Copy button; Your own questions; New things for the windows; A shopping list">

## How it works

![Phones and computers reach your Housekey, a Cloudflare Worker or a Node server in Docker. App files are served directly. The Housekey core checks who is signed in and what they may do, then calls a module, which keeps its data in the database. The admin section needs a passkey. A remote module can run as its own service, for example at home.](docs/images/architecture.svg)

A Cloudflare Worker sits in front of a set of static files. When a signed-in person opens `/`, the Worker looks up their session and returns the app's entry page, with the right manifest, icon and colours. The app's other files are served directly as static assets. The app calls `/api/me` to learn who is signed in, what they may do and their settings, and calls module APIs under `/api/<module>/`. Data lives in a D1 (SQLite) database, and database migrations run automatically. [With Docker](https://github.com/UseHousekey/housekey-starter#run-with-docker), a Node server does the same job, with the database in a SQLite file.

```
https://your-domain/                     the app, for the signed-in person (or a welcome page)
https://your-domain/join/<token>         single-use invite link
https://your-domain/apps/<app-id>/...    app files
https://your-domain/api/me               who am I, my permissions, my settings
https://your-domain/api/<module>/...     module APIs
https://your-domain/admin/               admin section (admin only)
```

## Get your own Housekey

Your Housekey is your own copy of the [starter](https://github.com/UseHousekey/housekey-starter): a small repository with only your apps, your modules and your settings. The framework comes from npm. There are three ways to make your copy:

- **On Cloudflare's free plan, without installing anything to put the example app online.** You need a free Cloudflare account and a GitHub or GitLab account. Read the starter's [quick start](https://github.com/UseHousekey/housekey-starter#quick-start) first: it explains the two fields of the Deploy form and the setup that must follow right away. The button copies the starter into a new repository of yours and deploys it.

  [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/UseHousekey/housekey-starter)

- **On your own machine with Docker**, behind Caddy, which takes care of HTTPS: see [Run with Docker](https://github.com/UseHousekey/housekey-starter#run-with-docker) in the starter.
- **On your computer first**, with Node 22.19 or later: `npm create @housekey@latest my-housekey` puts the starter in a new folder `my-housekey`. See [Your own apps and modules](https://github.com/UseHousekey/housekey-starter#your-own-apps-and-modules) in the starter.

The starter comes with Full house, an example app with its module, to change or replace: everyone in the house has a window, and their light comes on when they join.

For a home with Home Assistant, start from the [Home Assistant template](https://github.com/UseHousekey/housekey-home-assistant/tree/main/template) instead: the starter with the Home Assistant module and a home app, with its own Deploy button, or `npm create @housekey@latest my-home -- --template home-assistant`.

The [starter's README](https://github.com/UseHousekey/housekey-starter#readme) is the guide for owners: choosing your address, the setup code, Docker and backups, [updating](https://github.com/UseHousekey/housekey-starter#updating), phones, [recovery](https://github.com/UseHousekey/housekey-starter#recovery) when the admin is signed out everywhere or loses their passkeys, and adding your own apps and modules. What changed in each version, and what you need to do for it, is in the [changelog](CHANGELOG.md).

## Security model

- **Who is trusted.** The person who deploys Housekey chooses the modules (server code with full database access) and the apps (static files that anyone can download). Family members are not trusted: apps must show what they write as text, never as HTML. Anyone with access to your Cloudflare account can read the database and the logs, and so can take over the instance; keep that account to yourself and protect it with two-factor authentication.
- **On your own machine** (Docker), anyone with access to the machine, its Docker or the `housekey-data` volume can read the database and take over the instance. Keep backups as private as the machine.
- **Your repository is your server.** Whoever can push to its main branch changes the code that runs your instance. Keep write access to yourself, protect the main branch, and when Cloudflare asks for access to GitHub or GitLab, grant it for that repository only. Read what an update changes before merging it. Your copy may be public, so never commit secrets; `.dev.vars` and `.env` files are ignored by git for that reason.
- **Family members** sign in with a single-use invite link. Their device gets a 400-day cookie; only hashes of tokens are stored. The admin can see and sign out every device.
- **The admin** signs in like everyone else, plus a passkey confirmation for every admin action. Signed out on every device, the admin signs in again at `/admin/` with their passkey; nobody else can sign in that way. Admin actions only work from the admin page itself, never from an app's page, so a bug in an app can't use the admin's rights. "View as" shows an app as another person, read-only.
- **Logs.** Invite links are secrets until used. Stored request logs, which would contain them, are off in the default configuration; Housekey's own log lines (such as the generated setup code) are kept. Live logs (`wrangler tail`, the dashboard's live view), tracing if you turn it on, zone analytics and firewall events still show request paths, visible only to your Cloudflare account. Treat an invite link you see there as used: revoke it and create a new one.
- **Limits.** Wrong pairing and setup codes are rate limited per network. With your own domain you can also add Cloudflare's one free rate-limiting rule (Security, WAF, Rate limiting rules) for URI paths that equal `/pair` or start with `/join/`. It counts per IP over 10 seconds, so it only stops floods. It isn't available on `workers.dev`.
- **Known limits.** Until setup is done, anyone with the setup code can become the admin, so do it right after deploying. Two hostnames for one instance are two separate sign-ins; turn off `workers.dev` when you use your own domain. A script running in one person's app can create a pairing code for that person (every code is recorded in the audit log). In browsers without Fetch Metadata (Safari before 16.4) the admin page's protection against app scripts is weaker. There is one admin; losing every admin passkey needs [recovery](https://github.com/UseHousekey/housekey-starter#recovery).

The [architecture document](docs/architecture.md#security-model) has the details. Please report security problems privately, as described in the [security policy](SECURITY.md), not in a public issue.

## Free plan limits

Housekey is built to stay within Cloudflare's free plan for a family:

- **Workers:** 100 000 requests a day and 10 ms of CPU time per invocation (a request or a cron tick). App files, icons and framework files are static assets and don't count as Worker requests. A signed-in request costs one batched database read (a few rows); writes happen only on joins, pairing, daily session renewals, admin actions and your modules. A request to a running Worker instance uses a few milliseconds of CPU time. The first request or tick in a new instance also builds the core and uses more, typically 10 to 30 ms (not counting the separate startup of the script, which Cloudflare reports on its own), and more when a module job runs in it; when Housekey is quiet, Cloudflare starts new instances often, so on a small instance about one invocation in ten can be such a first one. Cloudflare allows occasional overruns and stops a Worker only when it goes over the limit consistently (error 1102, shown as "Exceeded CPU limit" in the dashboard); test instances that went over now and then had no invocation stopped. Waiting on the network or the database doesn't count.
- **D1:** 5 million rows read and 100 000 rows written a day, 5 GB of storage.
- **Static assets:** up to 20 000 files, at most 25 MiB each (the build checks both).
- **Worker size:** Cloudflare allows 64 MiB uncompressed. The build measures it (about 1.2 MiB with the starter and Full house), warns above 10 MiB and fails above 64 MiB.
- **Durable Objects:** live updates use one object per instance, which is billed for the time it is awake: 13 000 GB-s a day are free. It sleeps while nobody has an app open, and when only route changes are sent (as in the notes example and Full house) it wakes only briefly for each. A module with a source (a connection to another service) keeps it awake while someone has the app open, plus a minute: a household uses roughly 1 000 to 2 000 GB-s a day, and a wall tablet that never closes the app about 11 000. Each change a route publishes counts as one Worker request, and messages from browsers as 1/20 of one.
- **Cron triggers:** module jobs run from one of the five cron triggers an account has, once a minute: 1 440 of the daily requests. Without module jobs each run ends at once, without touching the database. All jobs due in the same minute run in one invocation and share its 10 ms of CPU time; waiting on the network doesn't count. If the account's cron triggers are all in use, a deploy with another one can fail: remove `triggers` from `wrangler.jsonc` when no module has a job.
- **Notifications** go to the browsers' push services, which cost nothing. A free Worker invocation may make 50 outgoing requests, shared with the module's own, so all `notify` calls of one request or tick reach at most 40 devices together on Cloudflare (each call of a live source 40), plenty for a household; encrypting for each device takes some of the invocation's CPU time.
- **Logs** are kept for a few days, with a daily limit on the free plan; see Cloudflare's pricing page for the current numbers.

When a daily limit is reached, the instance stops answering until the next day (UTC). Cloudflare's current limits are on its pricing pages.

## Packages

Housekey is published on npm as a set of packages. They all have the same version number and are released together; each requires the others at exactly that version.

| Package | What it is | In an instance |
|---|---|---|
| [`@housekey/core`](packages/core) | The framework: sign-in, people, roles, the admin API, the module interface. Runs anywhere; module authors import its types. | dependency |
| [`@housekey/cloudflare`](packages/cloudflare) | Runs the core as a Cloudflare Worker, with D1 and static assets. | dependency |
| [`@housekey/node`](packages/node) | Runs the core on Node.js with a SQLite file, for Docker and your own server. | dependency |
| [`@housekey/client`](packages/client) | The browser toolkit for apps. | dependency |
| [`@housekey/build`](packages/build) | The `housekey-build` command: checks apps and modules, builds the static files, bundles the Node server, updates Housekey. | devDependency |
| [`@housekey/testing`](packages/testing) | Helpers for testing a module on Node with an in-memory database. | devDependency |
| [`@housekey/admin-ui`](packages/admin-ui) | The admin section as ready-built files. | comes with `@housekey/build` |
| [`@housekey/create`](packages/create) | `npm create @housekey@latest` makes a new instance from the starter. | not installed |

## Development

This repository is a development instance of its own: `npm run dev` serves the notes example from `examples/` with the packages from `packages/`. Requires Node 22.19 or later.

```sh
git clone https://github.com/UseHousekey/housekey
cd housekey
npm install              # also builds the packages
npm run seed:local       # creates example people in the local database and prints invite links
npm run dev              # builds and starts wrangler dev on http://localhost:8787
```

Open one of the printed invite links and press **Join**; the notes app opens. Alice and Bob can write notes; Grandma can only read hers and has simple mode on. `seed:local` marks setup as complete, so a seeded database has no admin.

To try the setup flow and the admin section, start from an empty local database: `npm run dev` without seeding, open http://localhost:8787, and enter the setup code printed in the wrangler output (or set `SETUP_CODE` of at least 12 characters in `.dev.vars`, see `.dev.vars.example`). Chrome DevTools can emulate a passkey under **WebAuthn**. To reset, delete `.wrangler/state`.

Tests, the install test against the starter, conventions, the project layout and how releases are made are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

- [Architecture](docs/architecture.md): components, request flow, data model, migrations and security model.
- [App contract](docs/app-contract.md): how to build an app for Housekey.
- [Module contract](docs/module-contract.md): how to write a server module, in your instance or as a package of its own.
- [Changelog](CHANGELOG.md): what changed in each version.
- [Contributing](CONTRIBUTING.md): development setup, tests, conventions and releases.
- [Security policy](SECURITY.md): how to report a vulnerability.

## Ideas and requests

The [roadmap](ROADMAP.md) lists what is planned and which ideas are being considered. Missing something? Open an issue, or give a 👍 on the existing one.

## Support

Housekey is free and open source. If it's useful to you, you can [buy me a coffee on Ko-fi](https://ko-fi.com/devJasper).

## License

[MIT](LICENSE)
