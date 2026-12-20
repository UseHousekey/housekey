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
npm run typecheck   # every package, the examples, owner workspaces, e2e and the root tests
npm test            # Vitest: Node tests, the core tests inside the Workers runtime with a local D1 database, and the same core tests on Node with SQLite
npm run e2e         # Playwright (Chromium) against wrangler dev, then against the Node server (e2e:cloudflare and e2e:node run one each)
npm run build       # the deployable build: admin section, apps, dist/assets, app registry, Worker size check (warns above 10 MiB, fails above 64 MiB)
npm run dev         # build, then wrangler dev on http://localhost:8787
npm run build:node  # the same static files plus the Node server bundle, dist/server/server.mjs
npm run start:node  # runs the Node server bundle; configured by environment variables (see below)
npm run seed:local  # example people in the local database, prints invite links (add -- --database <file> for the Node server's database)
npm run db:generate # after changing the framework's Drizzle schema: new migration plus the bundled SQL module
```

Run `npm run typecheck`, `npm test` and `npm run e2e` before opening a pull request. CI (`.github/workflows/ci.yml`) runs the same commands, then `npm run build`.

## Tests

- **Node project** (`test/node`, `packages/build/test`, `packages/client/test`): the build CLI, the client toolkit, repository and configuration checks, the bundle size check.
- **Node project** also runs the Node adapter's tests (`packages/node/test`): the static file server, client address and proxy trust, configuration, the SQLite port (including several processes migrating one file at once) and graceful shutdown.
- **Workers project** (`packages/core/test`, `packages/cloudflare/test`, `examples/modules/*/test`, `modules/*/test`, `test/workers`): runs inside workerd through `@cloudflare/vitest-plugin`, with a local D1 database isolated per test file. Helpers are in `test/support`; module tests import them as `@housekey/test-support`.
- **core-node project**: the same core and module tests on Node, against an in-memory SQLite database through the Node adapter. The helpers reach the database through `@housekey/test-db`, which each project maps to its own implementation (`test/support/db-d1.ts`, `test/support/db-node.ts`). Tests that only make sense on Cloudflare (the Worker entry, the Workers CPU budget) live in `packages/cloudflare/test`.
- The tests never use the instance files (`src/worker.ts`, `housekey.apps.json`). They run their own Worker (`test/worker.ts`, `test/wrangler.jsonc`) with the example and two small fixture apps from `test/housekey.apps.json`, built by `npm run build:test` (run automatically by `npm test`) into `dist/test/assets` and `test/generated/`. `test/wrangler.jsonc` must keep the same settings as the root `wrangler.jsonc` apart from its entry and asset folder; a test checks that. `test/wrangler.one-app.jsonc` (entry `test/worker-one-app.ts`, the test build with only the notes app) must stay identical to `test/wrangler.jsonc` apart from `main`; a test checks that too.
- **End-to-end** (`e2e/`): Playwright starts `wrangler dev` on a free port with its own state folder under `.wrangler/`, so your dev database is never touched. `playwright.node.config.ts` runs the same tests against the Node server (bundled from `test/server.ts` and `test/server-one-app.ts`, plain HTTP on localhost), with its databases under `dist/e2e-node/`. One run uses a seeded database, the setup and admin flow and the single-app flow each start from an empty one and use a virtual passkey authenticator (Chromium's DevTools protocol). Set `HK_E2E_SCREENSHOT_DIR` to keep phone-size screenshots of the admin section.
- A test that needs the real browser (cookies, service worker, Fetch Metadata, passkeys) belongs in `e2e/`; everything else in Vitest.

### Running the Node server locally

`npm run build:node`, then `npm run start:node` with the configuration in environment variables:

- `PUBLIC_ORIGIN`: the HTTPS address people open, such as `https://home.example.com`. Required: the server rebuilds every request URL from it, because behind a TLS-terminating proxy it only sees plain HTTP. It never uses `X-Forwarded-Host` or `X-Forwarded-Proto`.
- `HOUSEKEY_INSECURE_LOCAL=1` (or `true`; `0`, `false` or empty mean off): instead of `PUBLIC_ORIGIN`, for a quick try on your own computer: plain HTTP on the loopback address, opened as `http://localhost:<port>`.
- `DATABASE_PATH` (default `/data/housekey.db`, or `.data/housekey.db` in the working folder in the insecure local mode; a new file and folder are readable by the server's user only), `PORT` (default 8787), `HOST` (bind address; default every interface, or `127.0.0.1` in the insecure local mode), `LOCALE`, `SETUP_CODE`.
- `TRUSTED_PROXIES`: addresses or CIDR ranges of your reverse proxy. Only requests from those addresses have their `X-Forwarded-For` read (right-most address that isn't a trusted proxy); otherwise the client address is the socket peer. Rate limits count per address. Without it, every visitor behind the proxy shares the proxy's address, and the server warns at startup.
- `ASSETS_DIR`: the static files; default `../assets` next to the server bundle, which is `dist/assets`.

For example, in Git Bash or another POSIX shell: `HOUSEKEY_INSECURE_LOCAL=1 npm run start:node` (the database goes to `.data/`, which is ignored by git). While setup is not finished, a generated setup code is printed to the console at startup and each time `/setup` opens. The bundle contains the core and every npm dependency and uses Node's built-in SQLite, so running it needs only Node and the `dist/server` and `dist/assets` folders.

### The Docker image

`docker build -t housekey .` runs `npm ci` and `npm run build:node` in a Node 22 build stage and copies only `dist/server/server.mjs` and `dist/assets` into a `node:22-bookworm-slim` runtime (non-root user `node`, database in the `/data` volume, health check on `GET /api/hk/health`). `.dockerignore` keeps `node_modules`, build output, local databases and secrets out of the build context. CI builds the image, waits for its health check and checks that it stops cleanly on SIGTERM. `compose.example.yaml` is what the README's Docker instructions use. To try it on your own computer, set `HOUSEKEY_DOMAIN=housekey.localhost` and `COMPOSE_PROJECT_NAME=housekey-try` in `.env` (so the trial never shares containers or volumes with a real instance on the same machine) and open `https://housekey.localhost`: Caddy then issues a certificate from its own local authority. If port 80 is taken (on Windows often by `http.sys`), add `HTTP_PORT=18080`. If 443 is taken too, set `HOUSEKEY_DOMAIN=housekey.localhost:8443` instead and, in `compose.yaml`, replace Caddy's three `ports:` entries with `"8443:8443"` and `"8443:8443/udp"`; `HTTPS_PORT=8443` alone doesn't work, because with a port in the domain Caddy listens on 8443 inside the container too. Browsers refuse passkeys on a certificate they warn about, so trust that authority first (its root certificate is `/data/caddy/pki/authorities/local/root.crt` in the `caddy` container). An automated browser that ignores certificate errors can sign in with a virtual passkey, but the service worker still fails to register on the untrusted certificate, so nothing that depends on it can be tested that way.

### Testing on a phone

Phones need HTTPS for cookies, the service worker and passkeys. Run `npx wrangler dev --local-protocol https` and expose it through a tunnel. The tunnel must forward the original `Host` header; if it rewrites it to `localhost`, every write, starting with **Join**, fails with `bad_origin`. Passkeys and cookies belong to the tunnel's hostname, so use one tunnel address for the whole test.

## Conventions

- **TypeScript, ESM, strict.** npm dependencies are pinned to exact versions and `package-lock.json` is committed; the GitHub Actions in CI are pinned to commit SHAs. Upgrades are separate, deliberate changes.
- **The core stays portable.** `packages/core` uses only web-standard APIs: no `cloudflare:*` imports, no Node built-ins, no Cloudflare packages (a test checks this). Cloudflare specifics live in `packages/cloudflare`.
- **Public and internal API.** `@housekey/core` exports only what instance owners and module authors use; adapters, the build and tests import `@housekey/core/internal`. Names starting with `Housekey` are user-facing API, names starting with `Hk` are ports and internals.
- **Migrations.** Framework migrations are generated by drizzle-kit from `packages/core/src/schema.ts` (`npm run db:generate`). Never rename or edit a committed migration: deployed databases record migrations by file name and never run a changed one again. Add a new migration instead, and keep it compatible with the previous release (add first, remove in a later release). Module migrations follow the rules in [docs/module-contract.md](docs/module-contract.md).
- **Comments** explain why, not what: non-obvious rationale, workarounds and public API docstrings. No comments that restate the code, no section-header comments, no step-by-step narration. Match the comment density of the file you edit.
- **Texts** go through the message catalogs (`packages/core/src/i18n`, `packages/admin-ui/src/i18n.ts`). English is complete; add the Dutch text too, or leave it out and it falls back to English.
- **Security-relevant changes** (sessions, step-up, view-as, setup, pairing, headers) come with a test that shows the attack failing, and an update to the security model in `docs/architecture.md`.
- **Examples** under `examples/` say that they are examples. Keep the instance files (`src/worker.ts`, `housekey.apps.json`) small and stable: forks edit them.
- **Contracts.** A change to what apps or modules see (the app contract, the module interface, `/api/me`, the client toolkit) updates `docs/app-contract.md` or `docs/module-contract.md` in the same change.
- Example people in tests and docs use neutral names (Alice, Bob, Grandma).
