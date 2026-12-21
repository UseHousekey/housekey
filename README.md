# Housekey

Housekey is an open-source framework for running a small web app for your family or household on your own domain. Everyone opens the same address and gets **one app that adapts to them**: their name, what they are allowed to do and their own settings. People join with a single-use invite link, stay signed in on that device, and can install the app to their home screen with its own name, icon and colours.

> **Status: pre-release.** The framework is complete for its first version but has not had a public release yet.

## Features

- **One app, fitted to each person.** Opening `https://your-domain/` shows the household's app, and the app shapes itself to who is signed in: Grandma gets large text and only the buttons she needs, Bob also sees the shopping list he may edit. Need more than that? An instance can also serve [several apps](#several-apps-advanced), with the admin choosing who gets which.
- **No passwords for family members.** The admin sends a single-use invite link. Opening it and tapping **Join** signs the device in for 400 days (renewed while in use).
- **Installable.** The app has its own web app manifest, icon and theme colour, so it installs as a proper home-screen app. On iPhone, a short pairing code moves the sign-in from Safari into the installed app.
- **Apps in any language.** An app is a folder of static files (plain HTML, a Vite build, Blazor WebAssembly, ...). Apps talk to the server through a small JSON API and an optional JavaScript toolkit. Name, icon and colours come from the app's standard [web app manifest](docs/app-contract.md#the-web-app-manifest).
- **Your own join and welcome pages.** An app can set the greeting and image on its invite page and the look of the public welcome page, or bring its own templates. An invite link shared in a chat shows a preview with the app's name and icon, without the person's name. See [Join page](docs/app-contract.md#join-page).
- **Server logic in modules.** Modules are TypeScript packages that add API routes, database tables and permissions. An example notes module and a matching notes app (Vite, TypeScript) are included. Modules can declare [secrets](docs/module-contract.md#secrets), such as an access token, and see the [client IP](docs/module-contract.md#client-ip) for coarse checks.
- **Remote modules.** A module can also run as its own service, in any language or on a computer at home. Housekey checks the person's permission and forwards the request with a short-lived signed token. See [Remote modules](docs/module-contract.md#remote-modules).
- **Roles and permissions.** The admin defines roles as bundles of permissions and can allow or deny single permissions per person.
- **Admin section with passkeys.** One admin manages people, invites, devices, roles and per-person settings. Admin actions require a recent passkey confirmation. The admin can view the app as another person (read-only) to check what they see.
- **Works offline.** A framework-owned service worker keeps apps available when the connection drops.
- **Runs on the Cloudflare free plan** (Workers, static assets and D1), **or on your own machine with Docker** (Node and a SQLite file). The same core runs on both.
- **English and Dutch** interface, with room for more translations.

## How it works

A Cloudflare Worker sits in front of a set of static files. When a signed-in person opens `/`, the Worker looks up their session and returns the app's entry page, with the right manifest, icon and colours. The app's other files are served directly as static assets. The app calls `/api/me` to learn who is signed in, what they may do and their settings, and calls module APIs under `/api/<module>/`. Data lives in a D1 (SQLite) database, and database migrations run automatically. [With Docker](#run-with-docker), a Node server does the same job, with the database in a SQLite file.

```
https://your-domain/                     the app, for the signed-in person (or a welcome page)
https://your-domain/join/<token>         single-use invite link
https://your-domain/apps/<app-id>/...    app files
https://your-domain/api/me               who am I, my permissions, my settings
https://your-domain/api/<module>/...     module APIs
https://your-domain/admin/               admin section (admin only)
```

## Quick start

You need a free [Cloudflare](https://dash.cloudflare.com/sign-up) account and a GitHub or GitLab account. You don't need to install anything.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/UseHousekey/housekey-starter)

1. **Click "Deploy to Cloudflare".** Cloudflare copies the [Housekey starter](https://github.com/UseHousekey/housekey-starter) into a new repository in your GitHub or GitLab account and sets up the build. In the form:
   - keep the suggested database name (Cloudflare creates the database for you);
   - for **SETUP_CODE**, use a random code of 16 or more characters, for example generated by your password manager; not a word or phrase. Keep it in your password manager. Codes shorter than 12 characters are ignored. You can also leave it empty: Housekey then generates one, which is harder to find (see [Finding the setup code](#finding-the-setup-code)).
2. **Wait for the first build** (a few minutes). Cloudflare shows the address of your Housekey, something like `https://housekey.<your-name>.workers.dev`. If you want your own domain, [set it up now](#choose-your-address-before-setup), before the next step.
3. **Do the setup right away.** Until setup is done, anyone who has or guesses the setup code can become the admin. Open the address: you see the setup page. Enter the setup code, then your name.
4. **Create a passkey.** Your browser asks you to save a passkey on this device (a phone, a computer with a fingerprint reader, Windows Hello or a security key). You use it to confirm admin actions. Setup then opens the admin section, and you are the admin.
5. **Create a role.** Open **Roles** and create one, for example "Family", with both notes permissions ticked (**Read notes** and **Write notes**).
6. **Invite the first person.** Open **People**, add a person, tick the "Family" role, and press **Create invite link**. Everyone gets the app automatically (out of the box: the example notes app); there is nothing to assign. Send the link. They open it on their phone and tap **Join**; their app opens. If a chat app opens the link in its own built-in browser, ask them to open it in Safari or Chrome instead; the join page says so too.
7. **Install the app on the phone.** See [Phones](#phones).

The admin is a person too and gets the same app. Give yourself a role on your own page (for example "Family") to use it; until then it says you have no access. To make the app simpler for someone, open their page, then **Advanced** → **Settings (JSON)**, and enter `{"simpleMode": true}`: the example notes app then shows larger text and fewer buttons. Settings are free-form JSON that your app reads; see [One app for everyone](docs/app-contract.md#one-app-for-everyone).

If the setup page answers *not found* before you finished setup, someone else completed it. Don't use [recovery](#recovery), which would keep their people and devices. Start over with an empty database: delete the D1 database in the dashboard, remove the `database_id` line from `wrangler.jsonc` in your repository if the deploy added one, and commit; the next build creates a new database.

### Choose your address before setup

Passkeys and sign-in cookies belong to one hostname. If you set up Housekey on `housekey.<your-name>.workers.dev` and later move to `family.example.com`, every device has to join again and the admin needs [recovery](#recovery) to get a passkey for the new address. So decide first:

- **No domain?** Skip this and use the `workers.dev` address. Moving later means everyone joins again.
- **Your own domain (recommended).** The domain's DNS must be on Cloudflare. In the Cloudflare dashboard, open **Workers & Pages**, then your Worker, then **Settings**, **Domains & Routes**, and add a custom domain. Then use only that address.
- **Use one hostname only.** Two addresses mean two separate sign-ins. Once the custom domain works, turn off the `workers.dev` address: in your repository, add `"workers_dev": false` to `wrangler.jsonc` and commit. Changing it only in the dashboard is undone by the next deploy, because the deploy applies `wrangler.jsonc`. Keep `workers.dev` on if it is your only address.
- **Always HTTPS.** Housekey only works over HTTPS and redirects plain `http://` page loads to `https://` itself. On your domain, also turn on **Always Use HTTPS** (SSL/TLS, Edge Certificates) and, once everything works, HSTS. Don't turn on HSTS's **Preload** or **Include subdomains** unless you know you need them. `workers.dev` addresses are always HTTPS.

### Finding the setup code

If you chose a `SETUP_CODE` in the deploy form, enter that. If you didn't, Housekey generates a 12-character code. Find it in any of these places (the setup page lists them too):

1. **The D1 console.** In the Cloudflare dashboard, open **Storage & databases**, then **D1 SQL database**, then your Housekey database, then **Console**, and run `SELECT generated_code FROM hk_setup`.
2. **The Worker logs.** In the Cloudflare dashboard, open **Workers & Pages**, then your Worker, then **Observability**. The code is written there each time the setup page opens; reload the setup page if you don't see it yet.
3. **Wrangler**, for developers (needs the repository on your computer and `npx wrangler login`): `npx wrangler d1 execute DB --remote --command "SELECT generated_code FROM hk_setup"`, or `npx wrangler tail` while you reload the setup page.

With Docker, run `docker compose logs housekey`: the code is printed when the server starts, as `housekey: setup code XXXX-XXXX-XXXX`, and again each time the setup page opens. Without Docker it appears in the server's console output.

The code stops working once setup is done. If too many wrong codes are tried (100 within an hour), the code you chose stops working for good and the setup page asks for the generated code instead.

### If the deploy can't create the database

The configuration deliberately has no `database_id`, so Cloudflare creates a fresh database on the first deploy (automatic creation is still in beta at Cloudflare). If your deploy fails with an error about the D1 database, create one yourself (dashboard: **Storage & databases**, **D1 SQL database**, **Create**, or `npx wrangler d1 create housekey`), copy its id and add it to the `d1_databases` entry in `wrangler.jsonc`: `{ "binding": "DB", "database_name": "housekey", "database_id": "<your id>" }`. If you gave the database another name in the deploy form, `database_name` must match it. Commit, and the next build uses it.

### Updating

The deploy button created your own copy of the starter. Every push to its main branch rebuilds and redeploys Housekey (Cloudflare runs `npm run build`, then `npm run deploy`, which builds again and deploys). Database changes are applied automatically on the first request after a deploy.

Your copy installs Housekey from npm. A weekly Dependabot pull request, or `npm run update-housekey` on your computer, brings in a newer version; see [Updating](https://github.com/UseHousekey/housekey-starter#updating) in the starter. Read what changed before you merge: whatever lands on your main branch runs as your server.

## Run with Docker

Housekey also runs on your own machine: a small home server, a NAS that runs Docker, or a rented server. The starter's `compose.example.yaml` runs Housekey behind [Caddy](https://caddyserver.com), which gets and renews the HTTPS certificate by itself.

You need:

- a machine that is always on, with [Docker](https://docs.docker.com/get-docker/) and Docker Compose 2.23 or later (check with `docker compose version`), and git;
- a domain name, for example `family.example.com`, whose DNS points at your public IPv4 address. If that address changes now and then, use a dynamic DNS service for the domain. Some internet providers share one address between customers (CGNAT); port forwarding is then impossible, so use the Cloudflare quick start;
- ports 80 and 443 reaching the machine (on a home network: forwarded in your router). Caddy needs both to get the certificate. They must also be free on the machine. If something else uses them (often a NAS's own web interface), set `HTTP_PORT=8080` and `HTTPS_PORT=8443` in `.env` and forward your router's ports 80 and 443 to those. If only one is taken, change only its variable: on Windows port 80 is often held by the system itself (`http.sys`), so with 443 free set just `HTTP_PORT=8080` and forward the router's port 80 to 8080. `docker compose logs caddy` shows certificate problems.

Housekey only works over HTTPS with a certificate every phone trusts; passkeys and the installed app depend on it. A plain `http://192.168.x.x` address on your home network won't work. If you don't want to open ports, use the Cloudflare quick start above instead.

1. **Get the code** and create your settings. Make your own copy of the [starter](https://github.com/UseHousekey/housekey-starter) on GitHub with **Use this template**, so that you can keep your changes and updates in it, then on the machine:
   ```sh
   git clone https://github.com/<you>/<your-copy>
   cd <your-copy>
   cp compose.example.yaml compose.yaml
   ```
   Create a file named `.env` next to it with your domain, the host name only, without `https://`. Decide it now: passkeys and sign-ins belong to this name, and moving later means everyone joins again.
   ```
   HOUSEKEY_DOMAIN=family.example.com
   LOCALE=en
   ```
2. **Start it:** `docker compose up -d --build`. The first build takes a few minutes.
3. **Get the setup code:** `docker compose logs housekey`. While setup is not finished, the code is printed at startup, as `housekey: setup code XXXX-XXXX-XXXX`, and again each time the setup page opens. Use the last code shown.
4. **Do the setup right away** at `https://family.example.com`, then continue with step 4 of the [quick start](#quick-start): create your passkey, a role, and invite people.

Good to know:

- **Your data** is in the Docker volume `housekey_housekey-data` (the file `housekey.db`). Keep it on the machine's own disk: a named volume, as in the example, not a network share (NFS, SMB), where SQLite's locking is unreliable.
- **One container per database.** Don't run two Housekey containers on the same volume.
- **Housekey's port stays private.** The example doesn't publish port 8787; only Caddy can reach it. Don't add a `ports:` entry for `housekey`: Housekey doesn't check the `Host` header and trusts Caddy to handle HTTPS.
- **`TRUSTED_PROXIES`** tells Housekey which address may report a visitor's real address (rate limits count per visitor, and modules see it as the client IP). The example gives Caddy the fixed address `10.83.47.2` on a small network of its own and trusts exactly that. If `docker compose up` says the address pool overlaps with another network, set `HOUSEKEY_NETWORK` in `.env` to three other numbers, without a trailing dot or `/29`, for example `HOUSEKEY_NETWORK=10.201.7`. Never trust a whole range such as `172.16.0.0/12`: it includes Docker's own gateway, and any process on the machine could then pretend to be any visitor.
- **Docker Desktop** (Windows, macOS) hides visitors' addresses from Caddy, so there everyone shares one rate-limit counter. On Linux each visitor is counted separately, except visitors who connect over IPv6: they share one counter.
- **Works outside, not at home?** Many routers can't reach their own public address from inside the home network. Turn on NAT loopback (hairpin NAT) in the router, or add a local DNS entry that points the domain at the machine's LAN address.
- **Health check:** the image checks `GET /api/hk/health` every 30 seconds, and `docker compose ps` shows `healthy`. It answers 503 when the database can't be prepared, for example after a failed update. Uptime monitors can use the same address; it reveals nothing about your household.

### Backups

```sh
docker compose exec housekey node --disable-warning=ExperimentalWarning -e "process.umask(0o077); require('node:fs').rmSync('/data/housekey-backup.db', { force: true }); new (require('node:sqlite').DatabaseSync)('/data/housekey.db').prepare('VACUUM INTO ?').run('/data/housekey-backup.db')"
docker compose cp housekey:/data/housekey-backup.db ./housekey-backup.db
```

This makes a consistent copy while Housekey runs; copying `housekey.db` itself can miss recent changes that still sit in `housekey.db-wal`. The copy stays in the volume until the next backup replaces it. The image has no `sqlite3` command; Node's built-in SQLite does the job. A backup contains everyone's sessions and data: keep it private and store a copy off the machine. On Windows, run these commands in PowerShell.

To restore `housekey-backup.db`:

```sh
docker compose stop housekey
docker compose run --rm --no-deps -u root -v "$PWD/housekey-backup.db:/restore.db:ro" housekey sh -c "install -o node -g node -m 600 /restore.db /data/housekey.db && rm -f /data/housekey.db-wal /data/housekey.db-shm"
docker compose start housekey
```

Removing the old `-wal` and `-shm` files matters: SQLite would otherwise apply them to the restored file. On a new machine, use the same `HOUSEKEY_DOMAIN`: passkeys and sign-ins belong to it.

### Updating with Docker

Make a backup first, update your copy of the starter (see [Updating](https://github.com/UseHousekey/housekey-starter#updating) there), then:

```sh
git pull
docker compose build --pull
docker compose up -d --pull always
```

Database changes are applied automatically when the new container starts. The two `--pull` options also bring in security updates of Node and Caddy, so running the last two commands now and then is worthwhile even without a new Housekey version. `compose.yaml` is your copy: when the starter's `compose.example.yaml` changes, compare the two and take over changes.

### Without Docker

`npm ci` followed by `npm run build:node` builds the server (`dist/server/server.mjs`) and the static files (`dist/assets`); `npm run start:node` runs it with Node 22.19 or later. It needs no other software, but it must sit behind a reverse proxy that handles HTTPS (Caddy, nginx, Traefik, ...). Settings are environment variables; `start:node` doesn't read `.env`, so set them in your service manager (for example `Environment=` lines in a systemd unit):

| Variable | Meaning |
|---|---|
| `PUBLIC_ORIGIN` | Required. The address people open, such as `https://family.example.com`. Housekey builds every URL from it, whatever the proxy sends. |
| `TRUSTED_PROXIES` | The proxy's address (or a small range), for example `127.0.0.1` when the proxy runs on the same machine. Only requests from there have their `X-Forwarded-For` header read. Without it, every visitor shares one rate-limit counter; with too broad a range, anyone who can reach Housekey directly can pretend to be any visitor, for rate limits and modules' client IP. |
| `HOST` | The address to listen on. Default: every interface. Use `127.0.0.1` when the proxy runs on the same machine, so Housekey isn't reachable from the network directly. |
| `PORT` | Default `8787`. |
| `DATABASE_PATH` | Default `/data/housekey.db` (the Docker location); set your own path outside Docker. The folder is created if missing. One running server per file. |
| `LOCALE` | `en` or `nl`. |
| `SETUP_CODE` | Optional: your own setup code, 16 or more random characters. |

Never expose Housekey's port to the internet without the proxy in front: it speaks plain HTTP and doesn't check which hostname was asked for. [CONTRIBUTING.md](CONTRIBUTING.md#running-the-node-server-locally) describes a local trial mode without HTTPS.

## Phones

- **Android (Chrome):** after joining, open the browser menu and choose **Install app** or **Add to Home screen**. The installed app stays signed in.
- **iPhone and iPad (Safari):** after joining, tap **Share** (on newer iPhones it sits behind **•••**), then **Add to Home Screen**; keep **Open as Web App** on if it is shown, then tap **Add**. An app on the home screen doesn't share Safari's sign-in, so it opens on a welcome page with a field for a pairing code. Back in Safari, the app shows a pairing code (the notes example has a **Show a pairing code** button); type it into the installed app. Codes last 10 minutes and work once. Never read a pairing code out or send it to anyone.
- **Another device for the same person:** create a new invite link on their page. Devices that are already signed in stay signed in.
- **Changing someone's app** (only with [several apps](#several-apps-advanced)): the installed app shows the new app the next time it opens. On iPhone the home-screen icon and name keep the old app's look until the person removes the icon and adds it again. On Android the icon may update after a day or so; if it doesn't, remove and re-install the app.
- **The admin's phone:** install the admin section from `/admin/` the same way. To sign an installed app in as the admin, use **Pair a device** on your own page in the admin section.

## Recovery

If the admin loses their passkeys, or signs out on their last signed-in device, nobody can open the admin section any more. Recovery reopens setup:

1. In the D1 console (or with `npx wrangler d1 execute DB --remote --command "..."`, which needs the repository on your computer and `npx wrangler login`), run:
   `UPDATE hk_setup SET completed_at = NULL, generated_code = NULL WHERE id = 1`

   With Docker, run the same SQL through Node (the image has no `sqlite3`), then restart Housekey; until it restarts it keeps treating setup as finished. The restart prints the new setup code:
   ```sh
   docker compose exec housekey node --disable-warning=ExperimentalWarning -e "new (require('node:sqlite').DatabaseSync)('/data/housekey.db').exec('UPDATE hk_setup SET completed_at = NULL, generated_code = NULL WHERE id = 1')"
   docker compose restart housekey
   ```
2. Open your Housekey address. The setup page asks for a **newly generated** code (a chosen `SETUP_CODE` is ignored for recovery); find it as described in [Finding the setup code](#finding-the-setup-code).
3. Finish setup with a new passkey. You are the same admin person as before. All your other admin devices are signed out, your old passkeys are removed, and your unused invites and pairing codes are cancelled. Everyone else stays signed in.

While setup is open, nobody can use the apps, so finish it soon. Avoid the lockout in the first place: add a second passkey (for example on your phone and your computer) in the admin section under **Passkeys**.

## Security model

- **Who is trusted.** The person who deploys Housekey chooses the modules (server code with full database access) and the apps (static files that anyone can download). Family members are not trusted: apps must show what they write as text, never as HTML. Anyone with access to your Cloudflare account can read the database and the logs, and so can take over the instance; keep that account to yourself and protect it with two-factor authentication.
- **On your own machine** (Docker), anyone with access to the machine, its Docker or the `housekey-data` volume can read the database and take over the instance. Keep backups as private as the machine.
- **Your repository is your server.** Whoever can push to its main branch changes the code that runs your instance. Keep write access to yourself, protect the main branch, and when Cloudflare asks for access to GitHub or GitLab, grant it for this repository only. Read what an update changes before merging it. Your copy may be public, so never commit secrets; `.dev.vars` and `.env` files are ignored by git for that reason.
- **Family members** sign in with a single-use invite link. Their device gets a 400-day cookie; only hashes of tokens are stored. The admin can see and sign out every device.
- **The admin** signs in like everyone else, plus a passkey confirmation for every admin action. Admin actions only work from the admin page itself, never from an app's page, so a bug in an app can't use the admin's rights. "View as" shows an app as another person, read-only.
- **Logs.** Invite links are secrets until used. Stored request logs, which would contain them, are off in the default configuration; Housekey's own log lines (such as the generated setup code) are kept. Live logs (`wrangler tail`, the dashboard's live view), tracing if you turn it on, zone analytics and firewall events still show request paths, visible only to your Cloudflare account. Treat an invite link you see there as used: revoke it and create a new one.
- **Limits.** Wrong pairing and setup codes are rate limited per network. With your own domain you can also add Cloudflare's one free rate-limiting rule (Security, WAF, Rate limiting rules) for URI paths that equal `/pair` or start with `/join/`. It counts per IP over 10 seconds, so it only stops floods. It isn't available on `workers.dev`.
- **Known limits.** Until setup is done, anyone with the setup code can become the admin, so do it right after deploying. Two hostnames for one instance are two separate sign-ins; turn off `workers.dev` when you use your own domain. A script running in one person's app can create a pairing code for that person (every code is recorded in the audit log). In browsers without Fetch Metadata (Safari before 16.4) the admin page's protection against app scripts is weaker. There is one admin; losing every admin passkey needs [recovery](#recovery).

The [architecture document](docs/architecture.md#security-model) has the details. Please report security problems privately through GitHub's **Report a vulnerability** on the repository's Security tab, not in a public issue.

## Free plan limits

Housekey is built to stay within Cloudflare's free plan for a family:

- **Workers:** 100 000 requests a day and 10 ms of CPU time per request. App files, icons and framework files are static assets and don't count as Worker requests. A signed-in request costs one batched database read (a few rows); writes happen only on joins, pairing, daily session renewals, admin actions and your modules.
- **D1:** 5 million rows read and 100 000 rows written a day, 5 GB of storage.
- **Static assets:** up to 20 000 files, at most 25 MiB each (the build checks both).
- **Worker size:** Cloudflare allows 64 MiB uncompressed. The build measures it (about 1.1 MiB with the notes example), warns above 10 MiB and fails above 64 MiB.
- **Logs** are kept for 7 days; the free plan takes up to 0.5 GB of logs a day.

When a daily limit is reached, the instance stops answering until the next day (UTC). Cloudflare's current limits are on its pricing pages.

## Your own apps and modules

Build one app. It shows or hides pages per person based on their permissions, and adapts its look with their settings. The [app contract](docs/app-contract.md#one-app-for-everyone) shows the pattern, and the example notes app does it on a small scale. An app is a folder of static files with an `index.html` and a standard web app manifest, whose `"housekey"` member holds Housekey's own fields (the app id and the minimum permissions someone needs to use it). The app can also set the greeting on the join page and the look of the public welcome page, or bring its own `join.html` and `welcome.html` templates; see [Join page](docs/app-contract.md#join-page).

Your instance is a copy of the [starter](https://github.com/UseHousekey/housekey-starter), which holds only your own files; the framework comes from npm. To make one on your computer, `npm create @housekey@latest my-housekey` downloads the starter into a new folder. The copy has:

- `src/modules.ts`: the modules to load, used by both `src/worker.ts` (Cloudflare) and `src/server.ts` (Node);
- `housekey.apps.json`: the app folder to include (usually one);
- `apps/<name>`: your apps, one npm workspace each (every workspace there with a `build` script is built by `npm run build`);
- `modules/<name>`: your modules, one npm workspace each, with tests in `modules/<name>/test`; a remote module (below) can instead be a single file such as `modules/lights.ts`;
- `.dev.vars`: local settings such as `SETUP_CODE` (not committed).

Modules that need an access token or another secret value declare it, and you set it as a Worker secret (`npx wrangler secret put LIGHT_HA_TOKEN`) or, with Docker or Node, as an environment variable; the admin section shows which ones are set. See [Secrets](docs/module-contract.md#secrets) in the module contract.

A module can also run as its own service, in any language or on a computer at home: list it with `remoteModule({ id, permissions, target })`, and Housekey checks the person's permission and forwards the request with a short-lived signed token the service verifies. See [Remote modules](docs/module-contract.md#remote-modules); `examples/services/hello` is a small example.

Run `npm install` after adding a workspace, and commit the updated `package-lock.json`: the deploy build installs exactly what the lockfile lists. Out of the box the instance runs the notes app and module, as its own copies in `apps/notes` and `modules/notes`. The starter's README walks through adding your own app and module and removing the example. See the [app contract](docs/app-contract.md) and the [module contract](docs/module-contract.md).

Apps whose build needs something other than Node, such as Blazor WebAssembly (.NET), must be published on your computer and the output committed, because the Cloudflare build has only Node. Exclude that folder from line-ending normalisation in `.gitattributes` (`apps/myapp-publish/** -text`), or the deployed files no longer match Blazor's integrity hashes, and don't publish into a folder named `dist`, which `.gitignore` excludes. The [app contract](docs/app-contract.md#blazor-webassembly) has the details.

### Several apps (advanced)

Most households are best served by one app that adapts to each person through permissions and settings. Several apps fit when the difference lies in the device or in who builds the app: a shared device such as a kitchen tablet, a small app for guests, apps written in different technologies, or apps made by different people. Each app has its own name, icon and colours on the home screen. List more folders in `housekey.apps.json` and name the default app, which everyone without an assigned app gets:

```json
{
  "apps": ["apps/family/dist", "apps/kitchen/dist"],
  "defaultApp": "family"
}
```

With two or more apps, the admin section shows an app picker on each person's page; people without an assigned app get the default app. Without `"defaultApp"` they see a "no app yet" page until the admin assigns one. Once a default exists there is no "no app" choice: everyone gets an app. To keep someone out, disable them or give them no permissions. With a single app, `"defaultApp"` isn't needed and the picker stays hidden.

## Development

Requires Node 22.19 or later.

```sh
npm install
npm run build            # builds the admin section and the apps, assembles dist/assets and the app registry, checks the Worker size
npm run seed:local       # creates example people in the local database and prints invite links
npm run dev              # builds and starts wrangler dev on http://localhost:8787
```

Open one of the printed invite links and press **Join**; the notes app opens. Alice and Bob can write notes; Grandma can only read hers and has simple mode on. `seed:local` marks setup as complete, so a seeded database has no admin.

To try the setup flow and the admin section, start from an empty local database: `npm run dev` without seeding, open http://localhost:8787, and enter the setup code printed in the wrangler output (or set `SETUP_CODE` of at least 12 characters in `.dev.vars`, see `.dev.vars.example`). Chrome DevTools can emulate a passkey under **WebAuthn**. To reset, delete `.wrangler/state`.

Tests, conventions and the project layout are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

- [Architecture](docs/architecture.md): components, request flow, data model and security model.
- [App contract](docs/app-contract.md): how to build an app for Housekey.
- [Module contract](docs/module-contract.md): how to write a server module.
- [Contributing](CONTRIBUTING.md): development setup, tests and conventions.

## Ideas and requests

The [roadmap](ROADMAP.md) lists what is planned and which ideas are being considered. Missing something? Open an issue, or give a 👍 on the existing one.

## License

[MIT](LICENSE)
