# Contributing to Housekey

Thanks for helping. This file covers the development setup, the tests and the conventions the code follows. How Housekey works is in [docs/architecture.md](docs/architecture.md).

Please report security problems privately through GitHub's **Report a vulnerability** on the repository's Security tab, not in a public issue.

## Setup

Requires Node 22.19 or later and npm. Windows, macOS and Linux all work.

```sh
npm install
npx playwright install chromium   # once, for the end-to-end tests
```

## Commands

```sh
npm run build:packages # dist folders of all packages (npm install runs it, and so do the builds below)
npm run typecheck      # every package, the examples, e2e and the root tests
npm test               # Vitest: Node tests, the core tests inside the Workers runtime with a local D1 database, and the same core tests on Node with SQLite
npm run e2e            # Playwright (Chromium) against wrangler dev, then against the Node server (e2e:cloudflare and e2e:node run one each)
npm run build          # the deployable build: packages, apps, dist/assets, app registry, Worker size check (warns above 10 MiB, fails above 64 MiB)
npm run dev            # build, then wrangler dev on http://localhost:8787
npm run build:node     # the same static files plus the Node server bundle, dist/server/server.mjs
npm run start:node     # runs the Node server bundle; configured by environment variables (see below)
npm run seed:local     # example people in the local database, prints invite links (add -- --database <file> for the Node server's database)
npm run db:generate    # after changing the framework's Drizzle schema: new migration plus the bundled SQL module
npm run test:starter   # the packages as an owner gets them, in a copy of the starter (a few minutes; see "The install test")
npm run screenshots    # the README images in docs/images, from a fresh instance of the starter (a few minutes; see "README images")
```

Run `npm run typecheck`, `npm test` and `npm run e2e` before opening a pull request. CI (`.github/workflows/ci.yml`) runs the same commands, then `npm run build`, and in a second job `npm run test:starter` against the starter's `main` (skipped with a warning while the starter is private).

## Tests

- **Node project** (`test/node`, `packages/build/test`, `packages/client/test`, `packages/create/test`, `packages/testing/test`, `examples/services/*/test`): the build CLI, the client toolkit, the example service's token check, `npm create @housekey` (arguments, safe unpacking, folder rules), repository and configuration checks, and what each package would publish (`test/node/packages.test.ts` runs `npm pack --dry-run` and checks the file list, the entry points and the versions).
- **Node project** also runs the Node adapter's tests (`packages/node/test`): the static file server, client address and proxy trust, configuration, the SQLite port (including several processes migrating one file at once) and graceful shutdown.
- **Workers project** (`packages/core/test`, `packages/cloudflare/test`, `examples/modules/*/test`): runs inside workerd through `@cloudflare/vitest-plugin`, with a local D1 database isolated per test file. The helpers are the sources of `@housekey/testing` (`packages/testing/src`); module tests import the package, the framework's own tests also use helpers it doesn't export.
- **core-node project**: the same core and module tests on Node, against an in-memory SQLite database through the Node adapter. The helpers import their database as `#database`, which `vitest.config.ts` maps to D1 for the Workers project (`test/support/db-d1.ts`) and to the package's own SQLite database elsewhere. Tests that only make sense on Cloudflare (the Worker entry, the Workers CPU budget) live in `packages/cloudflare/test`.
- Vitest and the type check of the tests map `@housekey/*` to the packages' sources, so `npx vitest` in watch mode picks up changes at once. Everything else (the builds, `npm run dev`, the end-to-end tests) uses the built `dist` folders; run `npm run build:packages` after changing a package if you call those tools directly.
- The tests never use the instance files (`src/worker.ts`, `housekey.apps.json`). They run their own Worker (`test/worker.ts`, `test/wrangler.jsonc`) with the example and two small fixture apps from `test/housekey.apps.json`, built by `npm run build:test` (run automatically by `npm test`) into `dist/test/assets` and `test/generated/`. `test/wrangler.jsonc` must keep the same settings as the root `wrangler.jsonc` apart from its entry and asset folder; a test checks that. `test/wrangler.one-app.jsonc` (entry `test/worker-one-app.ts`, the test build with only the notes app) must stay identical to `test/wrangler.jsonc` apart from `main`; a test checks that too.
- **End-to-end** (`e2e/`): Playwright starts `wrangler dev` on a free port with its own state folder under `.wrangler/`, so your dev database is never touched. `playwright.node.config.ts` runs the same tests against the Node server (bundled from `test/server.ts` and `test/server-one-app.ts`, plain HTTP on localhost), with its databases under `dist/e2e-node/`. One run uses a seeded database, the setup and admin flow and the single-app flow each start from an empty one and use a virtual passkey authenticator (Chromium's DevTools protocol). Set `HK_E2E_SCREENSHOT_DIR` to keep phone-size screenshots of the admin section.
- A test that needs the real browser (cookies, service worker, Fetch Metadata, passkeys) belongs in `e2e/`; everything else in Vitest.
- **Install test**: the published packages in a copy of the starter; see [The install test](#the-install-test).

### The install test

`npm run test:starter -- [<starter folder or git URL>]` tests the packages the way an owner gets them. The starter defaults to `HOUSEKEY_STARTER`, then `../housekey-starter`. It needs Docker running, unless you pass `--skip-docker`, and takes a few minutes.

1. It builds and packs every package (`scripts/release.mjs pack`, as the release does) and serves the tarballs from a registry for the `@housekey` scope on the loopback address.
2. It creates a copy of the starter's tracked files in the system's temporary folder with the packed `@housekey/create`, and runs `npm install` there. It checks that every `@housekey` package came from that registry and that nothing links back into this repository.
3. It runs the copy's `typecheck`, `test`, `build`, `wrangler deploy --dry-run` and `build:node`, then the end-to-end tests tagged `@instance` against the copy, on wrangler dev and on Node (`HK_E2E_INSTANCE=<folder>` points Playwright at an instance). Among them is `e2e/full-house.spec.ts`, which tests the starter's own app and is skipped everywhere else.
4. It builds the copy's Docker image and checks that it becomes healthy, doesn't run as root, stops cleanly, and that `compose.example.yaml` is valid.
5. Finally it joins as Alice and lights and decorates her window in Full house, repacks the packages as the next patch version and runs `npm run update-housekey`, checking that every package moved and that the session and her window survived.

Options: `--skip-docker` leaves out step 4, `--keep` keeps the copy, `--packs <folder>` takes tarballs from `release.mjs pack` instead of packing, and `--allow-drift` only warns when the starter's configuration and entry files differ from this repository's. Tag an end-to-end test `@instance` when it needs nothing beyond what the starter has (Full house and its `house` module, no notes): framework features with nothing app-specific, or the starter's app itself.

### Running the Node server locally

`npm run build:node`, then `npm run start:node` with the configuration in environment variables:

- `PUBLIC_ORIGIN`: the HTTPS address people open, such as `https://home.example.com`. Required: the server rebuilds every request URL from it, because behind a TLS-terminating proxy it only sees plain HTTP. It never uses `X-Forwarded-Host` or `X-Forwarded-Proto`.
- `HOUSEKEY_INSECURE_LOCAL=1` (or `true`; `0`, `false` or empty mean off): instead of `PUBLIC_ORIGIN`, for a quick try on your own computer: plain HTTP on the loopback address, opened as `http://localhost:<port>`.
- `DATABASE_PATH` (default `/data/housekey.db`, or `.data/housekey.db` in the working folder in the insecure local mode; a new file and folder are readable by the server's user only), `PORT` (default 8787), `HOST` (bind address; default every interface, or `127.0.0.1` in the insecure local mode), `LOCALE`, `SETUP_CODE`.
- `TRUSTED_PROXIES`: addresses or CIDR ranges of your reverse proxy. Only requests from those addresses have their `X-Forwarded-For` read (right-most address that isn't a trusted proxy); otherwise the client address is the socket peer. Rate limits count per address. Without it, every visitor behind the proxy shares the proxy's address, and the server warns at startup.
- `ASSETS_DIR`: the static files; default `../assets` next to the server bundle, which is `dist/assets`.

For example, in Git Bash or another POSIX shell: `HOUSEKEY_INSECURE_LOCAL=1 npm run start:node` (the database goes to `.data/`, which is ignored by git). While setup is not finished, a generated setup code is printed to the console at startup and each time `/setup` opens. The bundle contains the core and every npm dependency and uses Node's built-in SQLite, so running it needs only Node and the `dist/server` and `dist/assets` folders.

### The Docker image

The `Dockerfile` and `compose.example.yaml` live in the [starter](https://github.com/UseHousekey/housekey-starter), because owners build the image from their own copy; its README describes them, including a trial on your own computer with `housekey.localhost`. The image runs `npm ci` and `npm run build:node` in a Node 22 build stage and copies only `dist/server/server.mjs` and `dist/assets` into a `node:22-bookworm-slim` runtime (non-root user `node`, database in the `/data` volume, health check on `GET /api/hk/health`). In such a trial, an automated browser that ignores certificate errors can sign in with a virtual passkey, but the service worker still fails to register on the untrusted certificate, so nothing that depends on it can be tested that way.

### README images

The screenshots in `docs/images` show the starter's app, Full house, and come from `scripts/screenshots.mjs`. `npm run screenshots -- [<starter folder>]` (default `HOUSEKEY_STARTER`, then `../housekey-starter`) copies the starter's files as they are on disk, uncommitted changes included, to the system's temporary folder, installs this repository's packages there from the same loopback registry as the install test, and builds the Node server. It starts that server on a free port with an empty database and `PUBLIC_ORIGIN=https://family.example`; Chromium reaches it through request routing, so the invite links in the images show that address. It does the setup with a virtual passkey, adds Alice (the admin), Bob and Grandma (simple mode), lets them join, decorate their windows and answer a question, and photographs the pages, with the browser's clock fixed at dusk because the house's sky follows the hour. Chromium draws the 3D house with SwiftShader; if it shows the plain list instead, the script stops. It writes WebP files; the hero, setup, admin-on-a-phone and pairing images are composites drawn in the same browser, and the Make it yours image is cropped to that part of the menu so it stays readable at the width the READMEs show it. Run it again after a change to a page that one of the images shows, look at every image, and commit them. `docs/images/architecture.svg` is drawn by hand.

### Testing on a phone

Phones need HTTPS for cookies, the service worker and passkeys. Run `npx wrangler dev --local-protocol https` and expose it through a tunnel. The tunnel must forward the original `Host` header; if it rewrites it to `localhost`, every write, starting with **Join**, fails with `bad_origin`. Passkeys and cookies belong to the tunnel's hostname, so use one tunnel address for the whole test.

## Conventions

- **TypeScript, ESM, strict.** npm dependencies are pinned to exact versions and `package-lock.json` is committed; the GitHub Actions in CI are pinned to commit SHAs. Upgrades are separate, deliberate changes.
- **The core stays portable.** `packages/core` uses only web-standard APIs: no `cloudflare:*` imports, no Node built-ins, no Cloudflare packages. A test checks this with the same code that checks modules (`packages/build/src/portability.ts`). Cloudflare specifics live in `packages/cloudflare`.
- **Packages.** Relative imports in `packages/*/src` end in `.js` (except in the admin section, which Vite bundles), so the compiled files run in plain Node. All packages have the same version and depend on each other at exactly that version. Only the core depends on `drizzle-orm`; the other packages and the modules import it through `@housekey/core/drizzle` (adapters: `@housekey/core/drivers`), so there is one copy. The files in a package are listed in its `files` field; keep tests and sources out.
- **Public and internal API.** `@housekey/core` exports only what instance owners and module authors use; adapters, the build and tests import `@housekey/core/internal`, which is published but not a stable API. Names starting with `Housekey` are user-facing API, names starting with `Hk` are ports and internals.
- **Migrations.** Framework migrations are generated by drizzle-kit from `packages/core/src/schema.ts` (`npm run db:generate`). Never rename or edit a committed migration: deployed databases record migrations by file name and never run a changed one again. Add a new migration instead, and keep it compatible with the previous release (add first, remove in a later release; new columns nullable or with a default). Change existing rows only in a migration, never in code that fixes them later, so an instance that skips releases ends up with the same schema. Add no new constraints, unique indexes, triggers or restricting foreign keys on data the previous release writes, and let new code handle rows without the new values: the previous release, or an owner who goes back to it, keeps writing such rows. What this promises owners is under [Migrations](docs/architecture.md#migrations). Module migrations follow the rules in [docs/module-contract.md](docs/module-contract.md).
- **Comments** explain why, not what: non-obvious rationale, workarounds and public API docstrings. No comments that restate the code, no section-header comments, no step-by-step narration. Match the comment density of the file you edit.
- **Texts** go through the message catalogs (`packages/core/src/i18n`, `packages/admin-ui/src/i18n.ts`). English is complete; add the Dutch text too, or leave it out and it falls back to English.
- **Security-relevant changes** (sessions, step-up, view-as, setup, pairing, headers) come with a test that shows the attack failing, and an update to the security model in `docs/architecture.md`.
- **Examples** under `examples/` say that they are examples. The starter has the owners' copies of the instance files (`src/modules.ts`, `src/worker.ts`, `src/server.ts`, `housekey.apps.json`, `wrangler.jsonc`, `.dev.vars.example`); keep them small and stable, and change the starter with them (see [The starter](#the-starter)). The starter's example app, Full house, lives only there; the notes example here is the framework's own example and test.
- **Contracts.** A change to what apps or modules see (the app contract, the module interface, `/api/me`, the client toolkit) updates `docs/app-contract.md` or `docs/module-contract.md` in the same change.
- **Changelog.** A change that owners or module authors notice (a feature, a fix, a changed contract, a security fix) adds a line under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md), in the matching group (`Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, `Security`). Write it for an owner, not for the code: what changed for them. If owners must do something beyond installing the update (change a file, set a variable, not skip this release), add it under `### What you need to do` at the top of the section. Refactoring, tests and docs-only changes need no line. For a security fix, prefer a change that the previous release also respects, such as deleting sessions rather than flagging them, because an owner who goes back one release runs the old code on the new data.
- Example people in tests and docs use neutral names (Alice, Bob, Grandma).

## Releasing

All `@housekey` packages have one version and are released together; each requires the others at exactly that version. Before 1.0, a breaking change bumps the minor (0.2.0), anything else the patch (0.1.1). A prerelease (`0.2.0-beta.1`) is published under the npm tag `next`, so `npm install` never picks it.

### Before the first release

- The repository is public: GitHub offers required reviewers on free accounts only for public repositories, and npm adds provenance only for packages built from a public repository.
- The [starter](https://github.com/UseHousekey/housekey-starter) is public too: `npm create @housekey` downloads it, and the release workflow tests the tarballs in a copy of it.
- Environment `npm` (*Settings → Environments*) with you as required reviewer, and *Deployment branches and tags* limited to tags `v*`. Create it before the first tag is pushed: a workflow that names a missing environment creates it without any protection. Leave *Prevent self-review* off while you are the only maintainer, or nobody can approve.
- A tag ruleset on `v*` (*Settings → Rules → Rulesets → New tag ruleset*) that restricts creations, updates and deletions to the maintainers, so nobody else can start a release.

### Each release

1. On an up-to-date `main`, complete `## [Unreleased]` in `CHANGELOG.md`. Leave that change uncommitted; the next step accepts a change to `CHANGELOG.md` and nothing else.
2. `npm run release:version -- 0.2.0` sets the version in every package, in the references between them and in `package-lock.json`, and turns `Unreleased` into `## [0.2.0] - <today>` (`--date YYYY-MM-DD` for another date). It refuses other uncommitted changes, an invalid version, a version below the current one and an existing tag. For the first release it accepts the version the packages already have. It commits nothing and prints the next commands.
3. `npm ci`, `npm run typecheck`, `npm test`; commit on a branch, open a pull request and merge it once CI passes.
4. Tag the merged commit on `main` and push only the tag: `git switch main`, `git pull`, `git tag -a v0.2.0 -m "Release 0.2.0"`, `git push origin v0.2.0`.
5. The tag starts the **Release** workflow (`.github/workflows/release.yml`). It checks that the tag matches the packages' version and the changelog and is on `main`, runs all tests and builds, and in a separate job packs the packages (their checksums are in the run's summary). A third job installs exactly those tarballs into a copy of the starter's `main` and runs the install test on it. The publish job asks for your approval once that job has finished, whatever its result, and publishes only the tarballs the pack job uploaded (by the artifact's id and a hash of `SHA256SUMS`). Before approving, check that the run is "Release", started by your tag, on the merged commit of `main`, and read the starter job's summary (which starter commit was tested, and the result). A failure on a patch release is a real problem for owners: don't publish. On a breaking (0.x minor) release, compare it with the changelog's "What you need to do"; if that covers it, it is expected, and step 1 of "The starter" below fixes it. It publishes those same tarballs in dependency order through npm trusted publishing: no npm token, and provenance is added automatically (public repository only). Re-running it skips versions that are already on npm, so a run that stopped halfway can simply be re-run.

If the test job fails or the wrong commit was tagged, nothing was published: remove the tag (`git tag -d v0.2.0`, `git push origin :refs/tags/v0.2.0`), fix it through a pull request and tag again.

### The starter

Owners start from [housekey-starter](https://github.com/UseHousekey/housekey-starter), which installs the published packages and has its own example app, Full house, kept only there. After each release, in a clone of the starter:

1. Take the new version with `npm run update-housekey` (`npm run update-housekey -- --latest` for a breaking release) and make the changes the changelog's "What you need to do" asks for.
2. Copy every change to `src/worker.ts`, `src/server.ts`, `wrangler.jsonc` and `.dev.vars.example` to the same files in the starter, and to its `src/modules.ts` where the change applies there (the starter lists its own modules). `npm run check:starter -- <starter folder>` in this repository lists what still differs; only line endings may differ. When a change to the app or module contract affects Full house, change it in the starter too. Update the starter's README where owners notice the change. The release workflow compares the starter's `main` the same way and shows a warning when they differ.
3. `npm run typecheck`, `npm test`, `npm run build` and `npm run build:node` in the starter, then commit, including `package.json` and `package-lock.json`.
4. As soon as the packages are published, for every published version, prereleases included: tag that commit with the same version and push the tag (`git tag -a v0.2.0 -m "Housekey 0.2.0"`, `git push origin v0.2.0`). Starter tags follow the framework's versions: `npm create @housekey@0.2.0` downloads the starter at tag `v0.2.0`, so the files fit the packages they install. Until the tag exists, `npm create` for that version refuses (in a terminal it offers the current starter instead). A release that changes nothing in the starter still gets the tag, on the commit that took the new version.

The starter has no `package-lock.json` before the first release, because a truthful one can only come from the registry; its CI and its Docker build (`npm ci`) fail until then. Once every package of the first version is on npm: in the starter, `npm install`, check that `package-lock.json` resolves every `@housekey` package from `https://registry.npmjs.org/` and has no `file:` or local paths, run the checks of step 3 and `docker build .`, commit the lock file and tag the commit `v0.1.0` as in step 4.

### The first version of a package

npm only lets you add a trusted publisher to a package that already exists, so the first version of each package is published by hand:

1. Push the tag as above. When the publish job waits, reject it.
2. Download the run's `packages` artifact (`gh run download <run-id> -n packages -D <folder>`, or the zip on the run page, unzipped).
3. Sign in to npm with your own account (`npm login`, with two-factor authentication), then, in a clone at the tag: `node scripts/release.mjs publish <folder>`. It checks that the download is complete (`SHA256SUMS`), then publishes each tarball in dependency order, asking for your two-factor code. If it stops partway, run it again: it skips what is already on npm. `--dry-run` shows what it would do.
4. On npmjs.com, for every package: *Settings → Publishing access → Require two-factor authentication and disallow tokens*. Trusted publishers keep working with that setting.

Don't add the trusted publishers yet. npm expires a trusted publisher that hasn't published within 2 days, so add them just before you push the tag of the next release, and approve that release's publish job the same day; adding them late costs nothing. For each package, on npmjs.com under *Settings → Trusted publisher → GitHub Actions*: organization or user `UseHousekey`, repository `housekey`, workflow filename `release.yml`, environment name `npm`, and under *Allowed actions* tick **npm publish** (by default only `npm stage publish` is allowed, and the workflow uses `npm publish`). Or in PowerShell, with npm 11.15 or later:

```powershell
foreach ($p in 'core','admin-ui','client','build','cloudflare','create','node','testing') { npm trust github "@housekey/$p" --repo UseHousekey/housekey --file release.yml --env npm --allow-publish -y }
```

npm doesn't check the settings when you save them. If the publish job then fails with an authentication or 404 error, compare every field (they are case-sensitive), check that **npm publish** is allowed, and delete and recreate a trusted publisher that has expired; then re-run the failed job. Afterwards, the package page on npmjs.com shows the provenance.

A package added later goes the same way once: approve its first release; the job publishes the existing packages and stops at the new one. Publish that one with `node scripts/release.mjs publish` (it skips the others), disallow tokens for it, and add its trusted publisher before the next tag.

A published version can't be replaced. To fix a bad release, release the next patch version; `npm deprecate` can warn people away from the bad one.
