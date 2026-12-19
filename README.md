# Housekey

Housekey is an open-source framework for running small web apps for your family or household from one domain. Each person gets **their own app** at the same address. They join with a single-use invite link, stay signed in on that device, and can install the app to their home screen with its own name, icon and colours.

> **Status: pre-release, under construction.** Nothing here is ready for use yet. The features below are built; the deploy button and deployment instructions are still planned.

## Features

- **One app per person, one domain.** Opening `https://your-domain/` shows the app the admin assigned to that person. Grandma gets a large-button photo app, Bob gets a shopping list, both from the same URL.
- **No passwords for family members.** The admin sends a single-use invite link. Opening it and tapping **Join** signs the device in for 400 days (renewed while in use).
- **Installable apps.** Each app has its own web app manifest, icon and theme colour, so it installs as a proper home-screen app. On iPhone, a short pairing code moves the sign-in from Safari into the installed app.
- **Apps in any language.** An app is a folder of static files (plain HTML, a Vite build, Blazor WebAssembly, ...). Apps talk to the server through a small JSON API and an optional JavaScript toolkit.
- **Server logic in modules.** Modules are TypeScript packages that add API routes, database tables and permissions. An example notes module and a matching notes app (Vite, TypeScript) are included.
- **Roles and permissions.** The admin defines roles as bundles of permissions and can allow or deny single permissions per person.
- **Admin section with passkeys.** One admin manages people, invites, devices, roles, app assignment and settings. Admin actions require a recent passkey confirmation. The admin can view the app as another person (read-only) to check what they see.
- **Works offline.** A framework-owned service worker keeps apps available when the connection drops.
- **Runs on the Cloudflare free plan.** Workers, static assets and D1. The core is portable, so a Node/Docker adapter can be added later.
- **English and Dutch** interface, with room for more translations.

## How it works

A Cloudflare Worker sits in front of a set of static files. When a signed-in person opens `/`, the Worker looks up their session, finds the app assigned to them and returns that app's entry page, with the right manifest, icon and colours. The app's other files are served directly as static assets. Apps call `/api/me` to learn who is signed in and what they may do, and call module APIs under `/api/<module>/`. Data lives in a D1 (SQLite) database, and database migrations run automatically.

```
https://your-domain/                     the signed-in person's app (or a welcome page)
https://your-domain/join/<token>         single-use invite link
https://your-domain/apps/<app-id>/...    app files
https://your-domain/api/me               who am I, my permissions, my settings
https://your-domain/api/<module>/...     module APIs
https://your-domain/admin/               admin section (admin only)
```

## Quick start

Deployment instructions, including a "Deploy to Cloudflare" button, are still to come.

## Development

Requires Node 22 or later.

```sh
npm install
npm run typecheck
npm test                 # Vitest: Node checks plus tests inside the Workers runtime with a local D1 database
npx playwright install chromium   # once, for the end-to-end tests
npm run e2e              # Playwright (Chromium) against wrangler dev: a seeded database, plus a fresh one for the setup and admin flow
npm run build            # builds the admin section and the example app, validates the apps in housekey.apps.json and assembles dist/assets and the app registry
npm run seed:local       # creates example people in the local database and prints invite links
npm run dev              # builds and starts wrangler dev on http://localhost:8787
```

Open one of the printed invite links and press **Join**; the notes app opens. Alice and Bob can write notes, Grandma can only read hers. `seed:local` marks setup as complete, so a seeded database has no admin.

## Your own apps and modules

These files and folders belong to your instance; everything else is the framework:

- `src/worker.ts`: the modules to load;
- `housekey.apps.json`: the app folders to include;
- `apps/<name>`: your apps, one npm workspace each (every workspace there with a `build` script is built by `npm run build`);
- `modules/<name>`: your modules, one npm workspace each, with tests in `modules/<name>/test`;
- `.dev.vars`: local settings such as `SETUP_CODE` (not committed).

Run `npm install` after adding a workspace. Out of the box the instance runs the example notes app and module. To drop them, remove `notes` from `src/worker.ts` and its entry from `housekey.apps.json`; keep the `examples/` folder, because the framework's own tests use it. See the [app contract](docs/app-contract.md) and the [module contract](docs/module-contract.md).

To try the setup flow and the admin section, start from an empty local database: `npm run dev` without seeding, open http://localhost:8787, and enter the setup code printed in the wrangler output (or set `SETUP_CODE` of at least 12 characters in `.dev.vars`). Setup creates the admin with a passkey (a phone, a fingerprint reader, Windows Hello or a security key; Chrome DevTools can also emulate one under **WebAuthn**) and opens `/admin/`. To reset, delete `.wrangler/state`. `npm run build:admin` rebuilds only the admin section (Vite, in `packages/admin-ui`).

The app registry (`src/generated/`) and the apps' `dist/` folders are generated, not committed; `npm run build`, `dev`, `test` and `typecheck` regenerate them. The tests don't use your instance files: they run their own Worker (`test/worker.ts`, `test/wrangler.jsonc`) with the example and two small test apps from `test/housekey.apps.json`, built into `dist/test/assets` and `test/generated/`, so `npm test` leaves the instance build alone.

Migrations are identified by their file name: never rename or edit a committed migration; change the schema and run `npm run db:generate` to add a new one.

## Documentation

- [Architecture](docs/architecture.md): components, request flow, data model and security model.
- [App contract](docs/app-contract.md): how to build an app for Housekey.
- [Module contract](docs/module-contract.md): how to write a server module.

## License

[MIT](LICENSE)
