# Module contract

A module adds server logic to Housekey: API routes, database tables and permissions. Modules are TypeScript objects listed in your instance's `src/modules.ts`, which both entries load: `src/worker.ts` (Cloudflare) and `src/server.ts` (Node). Your own modules go in `modules/<name>`, one npm workspace each; a remote module, which is only a declaration, can instead be a single file such as `modules/lights.ts`. A module can also live in a repository of its own and be installed from npm or git: see [A module in its own repository](#a-module-in-its-own-repository). The [starter](https://github.com/UseHousekey/housekey-starter) comes with one example module, `modules/house`, behind its Full house app; it uses live updates, notifications and scheduled jobs. A smaller example is the notes module in this repository, `examples/modules/notes`, described under [Example: notes](#example-notes). A module can also live in a separate service, in any language, behind Housekey's permission checks: see [Remote modules](#remote-modules).

## Trust model

Modules are **trusted code** chosen by the deployer. They run inside the Worker with full access to the database, including the framework's own tables: it can read `hk_meta` (the instance secret), read sessions, passkeys and the audit log, and create a session for anyone. Installing a module is giving its author the admin role. The checks described below catch mistakes, not malicious code. Only install modules you trust, and always use Drizzle's query builder or bound parameters, never string-built SQL.

## Dependencies

A module is an npm package: a workspace in `modules/<name>`, or a package installed from npm or a git repository ([A module in its own repository](#a-module-in-its-own-repository)). It names the core as a peer dependency, which means it uses the instance's copy instead of bringing its own.

A module inside an instance (`modules/<name>`) takes whatever the instance has:

```json
{
  "peerDependencies": {
    "@housekey/core": "*"
  },
  "devDependencies": {
    "@housekey/testing": "*"
  }
}
```

The instance's own `package.json` lists every `@housekey` package with its version, so an update changes that one file. A module published on npm or installed from git lists the core versions it was made for instead; see [The package](#the-package).

Until 1.0, every minor version of Housekey (0.1, 0.2) may change what modules use. `housekey-build` stops when an installed module doesn't support the installed core, and names the module.

Import Drizzle from the core: `@housekey/core/drizzle` (`eq`, `and`, `sql`, …) and `@housekey/core/drizzle/sqlite-core` (`sqliteTable`, `text`, …). The core depends on one exact `drizzle-orm` version, and these entry points give the module that same copy; a second copy gives type errors and query objects the framework's database can't run. So don't list `drizzle-orm` in the module or in the instance. A module that uses `drizzle-kit` to write its migrations lists it under `devDependencies`; drizzle-kit finds `drizzle-orm` through the core. Other npm packages the module needs go under `dependencies` as usual.

Import nothing else from the core. Its other entry points, such as `@housekey/core/internal`, are for Housekey's own packages and may change in any release; `housekey-build` warns about them.

### Runs on every platform

A module must run on Cloudflare and on Node, so it uses web-standard APIs only (`fetch`, `crypto.subtle`, `URL`, `TextEncoder`, …). `housekey-build` checks this: it follows the imports of `src/worker.ts` and `src/server.ts`, and stops with the file and the import when a module, or an npm package it uses, imports `cloudflare:*`, `@cloudflare/*`, a Node built-in (`node:fs`, `path`), a platform's database driver (`drizzle-orm/d1`, `@housekey/core/drivers`) or one of Housekey's adapters. Type-only imports and tests don't count, and the two entry files themselves may import anything. In a repository that holds only a module, `npm run check` (see [The package](#the-package)) checks the module's own files; there, an import that doesn't resolve also fails the check, because the rest of the module could not be checked.

## Interface

Import the types from `@housekey/core`:

```ts
type LocalText = string | ({ en: string } & Record<string, string>); // one string, or one per locale

interface HousekeyModule {
  id: string;                         // ^[a-z][a-z0-9]{1,31}$, not reserved
  name?: LocalText;                   // shown in the admin role editor; defaults to the id
  permissions: ModulePermission[];
  migrations: { id: string; sql: string }[]; // ordered, forward-only
  secrets?: ModuleSecret[];           // values from the deployment's environment, see Secrets
  live?: ModuleLive;                  // topics apps subscribe to, see Live updates
  jobs?: ModuleJob[];                 // code that runs on a schedule, see Scheduled jobs
  routes(router: ModuleRouter): void;  // registers routes only: no side effects, may run more than once
}

interface ModuleSecret {
  id: string;                         // upper case, starts with the upper-cased module id and _
  description: LocalText;             // what it is and where to get it, shown to the admin
  optional?: boolean;                 // while not set, only the routes it guards answer 503
}

interface ModulePermission {
  id: string;                         // starts with `${module id}.`
  label?: LocalText;                  // short name in the role editor; defaults to the id
  description: LocalText;             // what it allows, shown under the label
}

type RouteOptions =
  | { permission: string }            // a declared permission, or "signed-in"
  | { secret: string };               // a declared secret another system sends, see Routes protected by a secret

interface ModuleRouter {              // get, post, put, patch and delete, each in two forms:
  post(path: string, opts: { permission: string }, handler: (c: ModuleContext) => Response | Promise<Response>): void;
  post(path: string, opts: { secret: string }, handler: (c: SecretRouteContext) => Response | Promise<Response>): void;
}

interface ModuleContext extends SecretRouteContext {
  person: { id: string; name: string; permissions: string[]; settings: Record<string, unknown> };
  viewAs: boolean;
}

interface SecretRouteContext {        // what every route gets; a secret route gets only this
  request: Request;
  url: URL;
  params: Record<string, string>;     // decoded route parameters
  db: HkDb;
  secrets: Readonly<Record<string, string>>; // this module's own secrets, see Secrets
  clientIp: string | null;            // the visitor's IP address, see Client IP
  waitUntil(p: Promise<unknown>): void;
  publish(topic: string, data: unknown, options?: { to?: string[] }): void; // see Live updates
  notify(options: NotifyOptions): Promise<{ sent: number; dropped: number }>; // see Notifications
  readJson<T = unknown>(opts?: { maxBytes?: number }): Promise<T>;
  json(body: unknown, status?: number): Response;
  error(status: number, code: string, message?: string, options?: { reason?: string }): Response;
}
```

Declare the module with `defineModule({ … })` (also from `@housekey/core`) instead of `const light: HousekeyModule = { … }` and TypeScript knows its secrets: `c.secrets.LIGHT_HA_TOKEN` is a `string`, an optional secret is `string | undefined`, and `{ secret: '…' }` only accepts a declared id. It returns the module unchanged.

- **`id`**: lowercase letters and digits, no dashes (it is also the table prefix). Reserved because framework URLs use them: `me`, `admin`, `setup`, `hk`, `pair`, `join`, `auth`, `apps`, `manifest`. `hk` is also the prefix of the framework's own migration ids (`hk/0000_init`), so a module can never collide with them. New framework endpoints only go under `/api/hk/`, `/api/me/`, `/api/admin/` and `/api/setup/`, so this list won't grow and no future release takes an id you use.
- **`permissions`**: the permissions the module defines, shown in the admin role editor grouped under the module's `name`. Ids match `^[a-z0-9][a-z0-9._:-]{0,63}$`, start with `<id>.` and are unique. Every permission needs a description. Localised texts need an `en` entry, which is the fallback; the admin sees the instance locale.
- **`person`**: who the request acts for. While the admin views the app as someone, this is the viewed person, with their permissions and settings.
- **`viewAs`**: `true` while the admin views the app as `person`. Writes are already blocked (see below); use it to skip side effects such as "last read" markers in GET handlers.
- **`db`**: `db.orm` is a Drizzle SQLite database (async API); `db.batch([...])` runs several statements atomically. Interactive transactions (`db.orm.transaction`) are not available on any platform; use `db.batch`. Check whether a write hit a row with `RETURNING`, not with driver-specific result metadata. A `select` inside `db.batch` must not return two columns with the same name (for example `id` from two joined tables): alias them, or Cloudflare D1 merges them.
- **`readJson()`**: requires `Content-Type: application/json` (415 otherwise), enforces the size limit (default 64 KB, 413 above it, counted while reading so a missing or wrong `Content-Length` doesn't help) and parses the body (400 `invalid_body` if it isn't JSON). Let its errors propagate: the framework turns them into those 400, 413 and 415 responses. The parsed value can be anything JSON allows, `null` included, so check its shape. Some clients escape every non-ASCII character as `\uXXXX` (six bytes each), so leave room for that when you derive `maxBytes` from a limit in characters or UTF-8 bytes. Non-JSON bodies are the module's own responsibility.
- **`secrets`**: the module's declared secrets by id, frozen. See [Secrets](#secrets).
- **`clientIp`**: the visitor's IP address, or `null` when unknown. A coarse hint, never proof of identity; see [Client IP](#client-ip).
- **`waitUntil()`**: run work after the response is sent.
- **`publish()`**: tell open apps that something changed; see [Live updates](#live-updates).
- **`notify()`**: send a notification to people's phones and computers; see [Notifications](#notifications).
- **`json()`**: a JSON response; framework security headers are added to every module response. Responses are per person: never mark them `Cache-Control: public`. A response to a request with a session cookie is always sent `private, no-store`, so the browser keeps no copy after the person signs out; a request without one (another system calling a route guarded by a secret) gets the route's own `Cache-Control`.
- **`error()`**: returns the standard error JSON `{ "error": code, "reason"?: …, "message"?: … }`. Use the framework codes where they fit (`invalid_body`, `not_found`, `payload_too_large`, `forbidden`) so apps can handle them in one place, and `reason` for a machine-readable detail apps can translate. For custom headers, return your own `Response`; the framework headers are still added.

A handler that throws or doesn't return a `Response` answers 500 `internal`; the error is logged, with the module's secret values replaced by `[redacted]` where the framework can find them (see [Secrets](#secrets)). Errors from `readJson()` are the exception: they become 400, 413 or 415, so let them propagate.

### Startup validation

The framework validates all modules when the Worker starts (`createWorker` does so before the first request) and stops with one error listing every problem:

- invalid, reserved or duplicate module ids;
- permission ids that are invalid, duplicated or lack the `<id>.` prefix, and permissions without a description;
- secret ids that aren't upper case, lack the `<ID>_` prefix, are declared twice or take a name the framework or Node.js uses, and secrets without a description (see [Secrets](#secrets));
- route paths that don't start with `/`, routes registered twice (also when only the parameter names differ, such as `/items/:id` and `/items/:itemId`), routes whose permission the module didn't declare (`admin` included: module routes can't require framework permissions), routes guarded by a secret the module didn't declare, and routes with both or neither of `permission` and `secret`;
- jobs whose id is invalid or appears twice, that have both or neither of `every` and `at`, an `every` outside 1 to 1440 or an `at` that isn't `HH:MM`, and a `run` that isn't a function (see [Scheduled jobs](#scheduled-jobs));
- migration ids that don't match `^[0-9]{4}_[a-z0-9_]+$`, appear twice or are not in ascending order, and migration SQL that breaks the rules below;
- live topics whose id is invalid, lacks the `<id>.` prefix or appears twice, whose permission the module didn't declare or whose description is empty, and a `source` that isn't a function (see [Live updates](#live-updates));
- for a remote module: its target, its permission gate and its options (see [Remote modules](#remote-modules)). A remote module can't declare `live`, `jobs` or an optional secret, and has no routes, so none guarded by a secret either.

`validateModules()` and `lintModuleMigrationSql()` are exported, so a module's own tests can run the same checks.

## Routes and the permission gate

- Routes are mounted at `/api/<id>`. Paths use Hono syntax (`/:noteId`) relative to that mount; the module root is `/`. Register fixed paths (`/search`) before parameter paths (`/:noteId`) at the same level, because the first match wins.
- A trailing slash doesn't matter. `HEAD` is answered by the `GET` handler. Unknown paths and methods return a JSON 404.
- Every route declares a permission or a secret. A permission is one the module declared, or `"signed-in"` for anyone with a valid session: the framework checks the session and the permission **before** your handler runs, and answers 401 (`unauthenticated` or `revoked`) or 403 `forbidden` otherwise. A secret is for other systems that can't sign in; see [Routes protected by a secret](#routes-protected-by-a-secret). There are no routes without either.
- Requests that change something (anything other than GET/HEAD) must pass the framework's same-origin check (403 `bad_origin`); this already happens before your handler. Routes guarded by a secret skip it.
- **GET handlers must not write.** When the admin views the app as someone, the framework blocks all other methods with 403 `view_as_read_only`, and relies on GET being read-only.
- Store data per person with `ctx.person.id`.
- Bound per-person growth (a maximum count or size). D1 limits are per instance, so one person's loop affects everyone.

## Secrets

A module that talks to another service, such as Home Assistant, needs a value that must not be in the code or the database: an access token, a password, an API key. Declare it as a secret and Housekey reads it from the environment of the deployment.

```ts
import { defineModule } from '@housekey/core';

export const light = defineModule({
  id: 'light',
  permissions: [{ id: 'light.use', description: 'Switch the lights.' }],
  migrations: [],
  secrets: [
    { id: 'LIGHT_HA_TOKEN', description: 'A long-lived access token from your Home Assistant profile page.' },
    { id: 'LIGHT_HA_URL', description: { en: 'The Home Assistant address, such as https://ha.example.com', nl: 'Het adres van Home Assistant, zoals https://ha.example.com' } },
  ],
  routes(r) {
    r.post('/on', { permission: 'light.use' }, async (c) => {
      const res = await fetch(`${c.secrets.LIGHT_HA_URL}/api/services/light/turn_on`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${c.secrets.LIGHT_HA_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ entity_id: 'light.living_room' }),
      });
      return res.ok ? c.json({ ok: true }) : c.error(502, 'light_unavailable');
    });
  },
});
```

On Cloudflare the Worker runs in Cloudflare's network, so Home Assistant must be reachable from the internet over HTTPS (for example through its remote access or a tunnel); a `.local` name or a LAN address works only on Docker or Node at home. To accept plain `http:` only where it stays on the home network, check the address with `isLocalAddress(new URL(value).hostname)` from `@housekey/core`: it is true for `localhost` and loopback and private addresses written as such (`127.0.0.1`, `10.x`, `172.16.x` to `172.31.x`, `192.168.x`, `[::1]`, `[fc…]` and `[fd…]`), the rule remote modules use; it doesn't resolve names.

- **Ids** are environment variable names: upper-case letters, digits and `_`, starting with the module id in upper case and `_` (`LIGHT_` for module `light`), so two modules can never share one. Names the framework or Node.js uses are refused, even when the module id matches: `PUBLIC_ORIGIN`, `HOUSEKEY_INSECURE_LOCAL`, `DATABASE_PATH`, `PORT`, `HOST`, `TRUSTED_PROXIES`, `ASSETS_DIR`, `LOCALE`, `SETUP_CODE`, `TIMEZONE`, `DB`, `ASSETS`, `NODE_ENV`, `PATH`, `HOME`, and everything starting with `HOUSEKEY_` or `NODE_`. Every secret needs a description: the admin sees it next to the secret's id.
- **`c.secrets`** holds only the module's own declared secrets, frozen: it never sees another module's secrets, the framework's settings or anything else in the environment. This keeps modules from using each other's or the framework's values by mistake; it is not a sandbox: module code runs in the same process and can read the whole environment (see [Trust model](#trust-model)). Values are read once, when the instance starts (Cloudflare: on the first request of each Worker instance), and kept exactly as set (a secret that guards a route without spaces or line breaks around it); an empty or whitespace-only value counts as not set.
- **A missing secret** doesn't stop the instance. Every route of that module answers `503` with `{"error":"module_unconfigured"}`, after the session and permission checks (so only people who may use the module learn that it isn't configured); other modules, the apps and the admin section keep working, and the module's jobs don't run. The server logs one line naming the module and the missing secret ids when it starts (Cloudflare: on the first request of each Worker instance, in Workers & Pages → your Worker → Observability or `npx wrangler tail`; Docker: `docker compose logs housekey`). Your handler never runs without all its required secrets.
- **An optional secret** (`optional: true`) is for a feature the module can do without, such as a route another system calls. While it is not set, only the routes it guards answer 503 `module_unconfigured`; the module's other routes and its jobs keep working, and `c.secrets` simply doesn't have it (`string | undefined` with `defineModule`). Check for it in code that uses it outside such a route. Leaving it empty is logged only when it matters: the first request such a route turns away logs one line naming the module and the secret, once per server process (on Cloudflare, once per Worker instance).
- **The admin section** lists each module's secrets under House settings, with "set", "not set" or "not set (optional)", and "too short" for a value under 32 characters on a secret that guards a route. It never shows a value, and no API returns one.
- **Never leak a value.** Don't return it in a response, don't log it and don't put it in an error message. If a handler throws anyway, the framework answers `500 internal` and logs the error as text (message, stack and one level of `cause`) with the module's secret values replaced by `[redacted]` (also when trimmed or JSON-escaped, and for work passed to `waitUntil()`). This is best effort: encoded forms (URL-encoded, Base64 in `Basic` auth) are not recognised, and neither are errors from a response body that streams after the handler returned, or your own `console.log` calls.
- **Never commit a value.** Keep secrets out of the repository, `wrangler.jsonc`, `compose.yaml` and the code.

### Setting secrets on Cloudflare

```sh
npx wrangler secret put LIGHT_HA_TOKEN
```

asks for the value and stores it encrypted with the Worker (run `npx wrangler login` first). You can also add it in the Cloudflare dashboard under Workers & Pages → your Worker → Settings → Variables and Secrets; choose type "Secret": a plain "Text" variable is removed by the next deploy, because `wrangler.jsonc` defines the variables. The Deploy to Cloudflare form asks for every name in your instance's `.dev.vars.example`, with the description from `cloudflare.bindings` in its `package.json`, so add your secret to both. Only plain text variables and secrets are read; Secrets Store bindings and JSON `vars` count as not set. For `wrangler dev`, put the values in a `.dev.vars` file next to `wrangler.jsonc` (git ignores it), one `NAME=value` per line. Your instance's `.dev.vars.example` lists the framework's own variables; add the names of your module's secrets there without values, so the next person knows what to set.

### Setting secrets on Node and Docker

The Node server reads module secrets from its environment variables when it starts. It doesn't read a `.env` file itself.

- **Docker Compose:** add the secret to the `environment:` of the `housekey` service in `compose.yaml`, taking its value from the `.env` file next to it:

  ```yaml
      environment:
        LIGHT_HA_TOKEN: ${LIGHT_HA_TOKEN:-}
  ```

  and in `.env`: `LIGHT_HA_TOKEN='…'` (single quotes: without them Compose treats a `$` in the value as a variable and silently cuts it off). The `:-` passes an empty value without a warning while `.env` doesn't have the secret yet; an empty secret counts as not set, so the admin section shows "not set" and the module answers 503 until you add it and run `docker compose up -d` again. Compose uses `.env` only to fill in the `${…}` placeholders in `compose.yaml`; a value reaches the container only through `environment:` (or an `env_file:` entry). Keep `.env` out of version control and readable only by you (`chmod 600 .env`). `compose.example.yaml` has a commented line to copy.
- **systemd:** `Environment=LIGHT_HA_TOKEN=…` in the service unit, or better `EnvironmentFile=/etc/housekey/secrets.env` with a file only root can read.
- **By hand:** set the variable in the shell that starts the server, or keep them in a file outside the repository and start the server with `node --env-file=/etc/housekey/secrets.env --disable-warning=ExperimentalWarning dist/server/server.mjs`.

### Changing a secret

Set the new value, then restart or redeploy. For a secret that guards a route, give the new value to every caller at once: a caller that keeps sending the old one gets its address refused after 10 tries (see [Routes protected by a secret](#routes-protected-by-a-secret)). On Cloudflare, `wrangler secret put` deploys the new value at once and new Worker instances use it; new requests use it as soon as the new version is live. On Node, environment variables are read at startup: restart the server (`docker compose up -d` after changing `.env`, which recreates the container; `systemctl restart` for systemd). Revoke the old token at the other service afterwards.

## Client IP

`c.clientIp` is the visitor's IP address as the server sees it, or `null` when it is unknown:

- **Cloudflare:** the `CF-Connecting-IP` header Cloudflare sets for every request; `null` when it is missing (for example in some local tests). With Cloudflare's Pseudo IPv4 set to overwrite headers, IPv6 visitors get a `240.x` address instead.
- **Node:** the address of the connection, or, when that connection comes from a reverse proxy listed in `TRUSTED_PROXIES`, the address the proxy reports in `X-Forwarded-For`. From anyone else `X-Forwarded-For` is ignored, so set `TRUSTED_PROXIES` correctly (see [Run with Docker](https://github.com/UseHousekey/housekey-starter#run-with-docker) in the starter), or every visitor gets the proxy's address. `c.clientIp` is only as trustworthy as `TRUSTED_PROXIES`: a catch-all or too wide range lets anyone who reaches the port choose it (Housekey warns about that at startup).

Use it as a **coarse hint only, never to decide who someone is or what they may do**. Permissions come from the session; an address proves nothing:

- Several households can share one public IPv4 address behind their provider's carrier-grade NAT (CGNAT), so "same address as home" can be a neighbour.
- Everyone on a guest Wi-Fi network has your home address while they are connected, and so does anyone who connects to your VPN.
- A phone on mobile data or a VPN has a different address even when it is in the house, and a home address changes now and then.
- With IPv6 every device has its own addresses, and phones change theirs often (privacy addresses). Compare the network part, the first 64 bits (`2001:db8:1:2::/64`), not the full address. Inside a home that is usually one /64; some routers hand out several.
- On a self-hosted server, visitors at home often arrive with a private address (10/8, 172.16/12, 192.168/16, fc00::/7) because of local DNS or NAT loopback, or, under some Docker setups, with Docker's gateway address; behind another proxy (such as Cloudflare in front of Caddy) it is that proxy's address. Check what `c.clientIp` shows from a phone at home and on mobile data before relying on it.
- On Node, addresses come as plain IPv4 (`203.0.113.7`) or IPv6 (`2001:db8::1`); IPv4 addresses carried in IPv6 (`::ffff:203.0.113.7`) are turned into plain IPv4.

An IP address is personal data under the GDPR. Don't store it unless you need to, and if you do, say why, keep it for a short, fixed time (for example delete rows older than 7 days) and keep only what you need (the /64 prefix or the /24 of an IPv4 address instead of the full address).

### Example: "only at home"

A module can tell whether a request probably comes from the home network by comparing `c.clientIp` with the home's current public address, for example from a Home Assistant sensor (such as the `myip` sensor of the "DNS IP" integration; check its entity id in Home Assistant, the example uses `sensor.myip`). This is a convenience, not a security check: a guest on the Wi-Fi passes it and the person on mobile data doesn't, so use it only for things like showing the doorbell camera first at home, never to unlock something.

```ts
function sameNetwork(a: string, b: string): boolean {
  if (a.includes(':') !== b.includes(':')) return false;
  if (!a.includes(':')) return a === b;
  // Compare the first four groups (the /64 network); expand "::" first.
  const groups = (ip: string) => {
    const [head = '', tail = ''] = ip.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    return [...h, ...Array(8 - h.length - t.length).fill('0'), ...t].map((g) => g.toLowerCase().padStart(4, '0'));
  };
  return groups(a).slice(0, 4).join(':') === groups(b).slice(0, 4).join(':');
}

r.get('/at-home', { permission: 'signed-in' }, async (c) => {
  if (!c.clientIp) return c.json({ atHome: false });
  const res = await fetch(`${c.secrets.LIGHT_HA_URL}/api/states/sensor.myip`, {
    headers: { Authorization: `Bearer ${c.secrets.LIGHT_HA_TOKEN}` },
  });
  if (!res.ok) return c.json({ atHome: false });
  const { state } = (await res.json()) as { state: string };
  return c.json({ atHome: sameNetwork(c.clientIp, state) });
});
```

If the home has IPv6, the sensor needs to report the home's IPv6 network as well; a phone that connects over IPv6 never matches an IPv4 address.

## Live updates

Changes reach open apps at once over one WebSocket per page. A module declares **topics**, fixed at startup like permissions, and publishes to them in two ways: from its routes with `c.publish()` (events), and from a **source**, code that runs while someone is subscribed (events and kept values).

```ts
interface ModuleLive {
  topics: { id: string; permission: string; description?: LocalText }[];
  source?(ctx: LiveSourceContext): Promise<void>;
}

interface LiveSourceContext {
  publish(topic: string, data: unknown, options?: { key?: string }): void;
  forget(topic: string, key: string): void;
  kept(topic: string): string[];
  signal: AbortSignal;
  secrets: Readonly<Record<string, string>>;
  db: HkDb;
  notify(options: NotifyOptions): Promise<{ sent: number; dropped: number }>; // never throws here, see Notifications
}
```

- **Topics**: ids follow the permission id rules (`^[a-z0-9][a-z0-9._:-]{0,63}$`) and start with `<id>.`. Each needs a permission the module declares, or `"signed-in"`. Only people with that permission can subscribe, and it is checked again for every message. The `description` is for people reading the module's code; it isn't shown anywhere.
- **`c.publish(topic, data, { to })`** in a route sends an event. Events are never kept: an app loads the current state with its normal GET when it gets `reset` and applies each message, or simply loads again on each one. `to` is a list of person ids: only they get the event, and only if they also hold the topic's permission, which keeps per-person data (as in the notes example) from reaching anyone else. It is fire and forget and does nothing while the admin views the app as someone. It throws for a topic the module didn't declare and for a `to` that isn't a list of strings, mistakes the first test finds. Data that isn't JSON or is over 64 KB as JSON is logged and dropped instead, because `publish` usually follows a write that is already stored: publish ids rather than whole records.
- **Kept values** come only from a source: `ctx.publish(topic, data, { key })` also keeps the message as the latest value for `key` (at most 2,000 keys per topic, keys of 1 to 256 characters). A new subscriber gets a reset marker, then every kept value, then changes as they happen; a reconnect after a gap goes the same way. `ctx.forget(topic, key)` drops a value and tells subscribers, and `ctx.kept(topic)` lists the keys a topic keeps. Kept values live in memory and are dropped when the source stops. `ctx.publish` and `ctx.forget` never throw: a message that breaks a rule above, or names a topic the module didn't declare, is dropped and logged once per topic.
- **The source's lifecycle**: the framework starts `source` when the first browser subscribes to one of the module's topics, and aborts `ctx.signal` 60 seconds after the last one leaves, so a phone reloading the page doesn't restart it. `source` should return only once `ctx.signal` is aborted: when it returns or throws while still wanted, that is logged and it starts again after 1, 2, 4 … up to 60 seconds (after 1 second again once a run lasted a minute). Kept values stay during such a restart, so the new run publishes every value again and, after reconnecting, forgets the kept keys its snapshot no longer has (`ctx.kept`). A run that ignores `ctx.signal` keeps running next to the new one, so stop everything when it is aborted. Errors are logged with the module's secrets replaced. A module whose secrets aren't all set gets no running source.
- **Portable**: a source uses the global `WebSocket` and `fetch`, which exist on Workers and Node 22.
- **Event listeners run outside `source`'s promise**: an exception thrown in one isn't caught by the framework, and on Node it stops the server. Guard your own parsing there, as below.

```ts
live: {
  topics: [{ id: 'lights.state', permission: 'lights.read' }],
  async source(ctx) {
    const socket = new WebSocket(`wss://${ctx.secrets.LIGHTS_HOST}/events`);
    ctx.signal.addEventListener('abort', () => socket.close());
    const seen = new Set<string>();
    socket.addEventListener('message', (event) => {
      let message: { type: string; lamps?: { id: string; on: boolean }[] };
      try {
        message = JSON.parse(event.data as string);
      } catch {
        console.warn('lights: a message that is not JSON');
        return;
      }
      for (const lamp of message.lamps ?? []) {
        seen.add(lamp.id);
        ctx.publish('lights.state', lamp, { key: lamp.id });
      }
      // The first message is the full list: drop what an earlier run kept for lamps that are gone.
      if (message.type === 'snapshot') {
        for (const id of ctx.kept('lights.state')) if (!seen.has(id)) ctx.forget('lights.state', id);
      }
    });
    await new Promise((resolve) => socket.addEventListener('close', resolve));
  },
},
```

On Cloudflare the sockets and sources live in one Durable Object per instance (`HousekeyLive`), on Node in the server process. On Cloudflare's free plan the object is billed for the time it is awake, which is while a source runs: while someone has an app with its topic open, plus 60 seconds. A household stays well within the free allowance, but a wall tablet that never closes the app keeps a source running all day, which uses most of it; say so in your module's README if it has a source. Messages from browsers count as 1/20 of a request, each `publish` from a route as one request. Without the object's binding, live updates are off: `/api/hk/live` answers 503 `live_unavailable` and `publish` does nothing.

The limits per socket and session, and what an app sees, are in the [app contract](app-contract.md#live-updates).

## Routes protected by a secret

Other systems can't sign in: a Home Assistant automation, a webhook from another service, an iPhone Shortcut. They prove themselves with a secret instead, sent as `Authorization: Bearer <value>`:

```ts
import { defineModule } from '@housekey/core';

export const doorbell = defineModule({
  id: 'doorbell',
  permissions: [{ id: 'doorbell.see', description: 'See who is at the door.' }],
  migrations: [],
  secrets: [
    { id: 'DOORBELL_HOOK_SECRET', description: 'Any long random value; the doorbell sends it with each ring.', optional: true },
  ],
  live: { topics: [{ id: 'doorbell.rings', permission: 'doorbell.see' }] },
  routes(r) {
    r.post('/ring', { secret: 'DOORBELL_HOOK_SECRET' }, async (c) => {
      const body = await c.readJson<{ camera?: unknown } | null>();
      c.publish('doorbell.rings', { camera: typeof body?.camera === 'string' ? body.camera : null });
      return c.json({ ok: true });
    });
  },
});
```

The other system then calls `POST https://home.example.com/api/doorbell/ring` with the header `Authorization: Bearer <the value>` (in Home Assistant, for example, a `rest_command` with that header).

- **The secret** must be one the module declares; the startup check refuses any other. Its value must be random and at least 32 characters long: `openssl rand -hex 32` makes one. Only the length is checked, so don't make one up (`homeassistant-notify-secret-2026` is long enough but easy to guess). A shorter value counts as not set, and the server logs a line saying why. Spaces and line breaks around the value are ignored. Make it `optional` when the rest of the module works without it.
- **Checks before your handler**, in this order: the setup gate (503 `setup_required` until setup is finished); 503 `module_unconfigured` while this secret, or a required one, is not set; 429 `rate_limited` (with `Retry-After` and a message) once the caller's address sent 10 wrong values for this secret within 10 minutes, counted over all routes this secret guards and refused even with the right value until those 10 minutes are over; then 401 `unauthenticated` (with `WWW-Authenticate: Bearer`) for a missing or wrong value. A request without an `Authorization: Bearer` header is not counted. The server logs a refused call (at most once a minute per route, never the value) and one line when an address reaches the limit, naming the module, the secret and until when. The comparison takes the same time whatever the value, so it can't be guessed character by character. A successful call writes nothing to the database.
- **No cookie and no session**: the framework never reads the session cookie for these routes, and the context has no `person` or `viewAs`. The same-origin check is skipped, because there is nothing a cross-site page could forge: the browser doesn't add the bearer value by itself. Body limits, API headers and error handling are as for every module route.
- **`c.publish`** reaches everyone subscribed who holds the topic's permission (or the people in `to`). `clientIp` is the caller's address.
- **Treat the value like a password**: anyone who has it can call the route. Change it (see [Changing a secret](#changing-a-secret)) when it may have leaked, and declare one secret per caller rather than sharing one. After changing a value, update every caller at once: callers in one household usually share one public address, so a caller that still sends the old value locks out every caller of that secret from the same address. On Node behind a reverse proxy, set `TRUSTED_PROXIES` (see [Client IP](#client-ip)): without it every caller seems to come from the proxy, and anyone could keep a secret's callers locked out.

## Scheduled jobs

A job is module code that runs on its own: every few minutes, or once a day at a set time.

```ts
interface ModuleJob {
  id: string;                         // ^[a-z0-9][a-z0-9_-]{0,63}$, unique within the module
  every?: number;                     // minutes, 1 to 1440
  at?: string;                        // "HH:MM", daily, in the instance time zone
  run(ctx: JobContext): Promise<void>;
}

interface JobContext {
  secrets: Readonly<Record<string, string>>;
  db: HkDb;
  publish(topic: string, data: unknown, options?: { to?: string[] }): void; // as c.publish
  notify(options: NotifyOptions): Promise<{ sent: number; dropped: number }>; // as c.notify; await it
  now: number;                        // the tick's time, milliseconds since the epoch
  timeZone: string;                   // the instance time zone, such as "Europe/Amsterdam"
  signal: AbortSignal;                // aborted when the server stops or the run reaches 15 minutes
}
```

```ts
jobs: [
  { id: 'refresh', every: 10, run: async (ctx) => { /* fetch the other service's state and store it */ } },
  { id: 'evening', at: '19:00', run: async (ctx) => { /* … */ } },
],
```

- **One tick a minute** runs every job that is due. Give exactly one of `every` or `at`. `every` counts whole minutes from the minute the last run started. An `at` job runs at the first tick at or after its time on a day it hasn't run yet; on the day the clocks skip that time, it runs just after the change. A new `at` job whose time already passed today first runs tomorrow; a new `every` job runs at the first tick. After downtime a job runs once, never once per missed time: an `at` job whose time passed while the server was down runs at the first tick that day, and not at all once the day is over.
- **One run at a time**: each run is recorded in the `hk_job` table and claimed with one conditional update, so two ticks (two Worker invocations, or several Node processes on one database) never run a job twice, and a job that is still running is not started again. If the server dies during a run, the job is free again 15 minutes after the run began, and the server logs that it runs it again. On Cloudflare a run that ignores `ctx.signal` is stopped at 15 minutes; on Node it keeps running, and the same process doesn't start the job again until it ends (another process on the same database would).
- **A run that throws** is logged with the module's secrets replaced and waits for its next due time; there is no retry. A run should stop when `ctx.signal` is aborted.
- **No jobs before setup**, and none for a module whose required secrets aren't all set (logged once when the server starts). A module with only an optional secret missing runs its jobs; check `ctx.secrets` yourself.
- **The instance time zone**: setup stores the time zone of the admin's browser; the `TIMEZONE` variable (an IANA name such as `Europe/Amsterdam`) overrides it. Without either, jobs use UTC and the server logs a warning. The admin section shows the zone in use, and where it comes from, under House settings. `ctx.timeZone` has it for times you work out yourself.
- **Keep a job light.** On Cloudflare's free plan an invocation gets about 10 ms of CPU time, and all jobs due in the same minute run in one invocation and share it (in a new Worker instance also with building the core, which can take about as much as the 10 ms itself; see [Free plan limits](../README.md#free-plan-limits)). Waiting on the network or the database doesn't count, but parsing a large response or a long loop does. Fetch only what you need, spread big work over several runs, and give jobs that do real work different times.
- **On Cloudflare** the tick is a cron trigger in `wrangler.jsonc` (`"triggers": { "crons": ["* * * * *"] }`, already in the starter). It uses one of the five cron triggers a Cloudflare account has, worth knowing if you run several Workers, and 1,440 of the 100,000 requests a day of the free plan. Jobs run through `ctx.waitUntil`, for at most 15 minutes. `wrangler dev` doesn't run the cron trigger by itself: start a tick with `curl http://localhost:8787/cdn-cgi/local/scheduled`. **On Node** a timer runs the tick just after each full minute; stopping the server aborts `ctx.signal` and waits briefly for running jobs. Without any module job the tick returns at once, without touching the database.

There are no cron expressions and no per-person schedules in the framework. For reminders at a time each person chooses, run a job every minute that checks a table of your own:

```ts
import { sql } from '@housekey/core/drizzle';

// In the module's jobs:
{
  id: 'reminders',
  every: 1,
  run: async (ctx) => {
    const due = await ctx.db.orm.all<{ id: string; person_id: string; text: string }>(
      sql`SELECT id, person_id, text FROM reminders_reminder WHERE due_at <= ${ctx.now} AND sent_at IS NULL LIMIT 50`,
    );
    for (const reminder of due) {
      // Claim it first, so a reminder is never sent twice.
      const claimed = await ctx.db.orm.all(sql`UPDATE reminders_reminder SET sent_at = ${ctx.now} WHERE id = ${reminder.id} AND sent_at IS NULL RETURNING id`);
      if (claimed.length > 0) ctx.publish('reminders.due', { id: reminder.id, text: reminder.text }, { to: [reminder.person_id] });
    }
  },
},
```

Store each reminder's `due_at` as a moment in time (milliseconds), and index it. Let the app work it out in the browser from the local time the person picks (`new Date(2026, 5, 10, 7, 30).getTime()`) and send it with the reminder: the person's device knows their time zone, also while they travel, and a route has no time zone of its own. The query then reads one small range a minute, which stays far within the free plan.

## Notifications

A module can send a notification to the phones and computers of people who turned notifications on in their app (see the [app contract](app-contract.md#notifications)). It works the same from a route, a route protected by a secret, a job and a live source:

```ts
const { sent, dropped } = await c.notify({
  title: 'Front door',
  body: 'The front door has been open for 10 minutes.',
  url: '/',
  tag: 'lock.front_door',
  to: { permissions: ['doors.alerts'] },
  urgency: 'high',
  ttl: 3600,
});
```

```ts
interface NotifyOptions {
  title: string;                      // 1 to 120 characters
  body?: string;                      // at most 1,000 characters
  url?: string;                       // a path on the instance, opened on a tap: '/' (default), '/apps/…', '/?x=1'; at most 512 characters
  tag?: string;                       // 1 to 64 characters; a newer notification with the same tag replaces the older one
  to: { permissions?: string[]; people?: string[] }; // see Recipients
  urgency?: 'normal' | 'high';        // 'normal' by default; 'high' asks for delivery at once, even to a phone saving battery
  ttl?: number;                       // seconds a push service keeps it for an offline device: 0 to 2,419,200 (28 days), one day by default
}
```

Besides the limits per field, title, body, url and tag together may take at most 3,993 bytes as JSON. Latin text stays far below that; 1,000 characters of Chinese or Japanese text take three bytes each, and control characters six, so long non-Latin text with a long `url` can exceed it within the character limits.

- **Recipients**: people who hold any of `to.permissions` (permissions this module declares) and/or are in `to.people` (person ids); with both, only people who match both. Only active people, on devices with an active session that turned notifications on, get it. A device belongs to one session: signing out, revoking the device and disabling the person remove it. To notify everyone in the house (a doorbell, say), declare a permission such as `doorbell.ring` and give it to the household's roles; `signed-in` is not a permission you can send to.
- **What arrives**: the title, the body and the recipient's app icon. A tap opens `url` in an open app window of the instance, or a new one. A newer notification with the same `tag` replaces the older one and alerts again (sound or vibration, where the device allows). Keep personal details out of the text: it can show on a locked screen.
- **Best effort**: `sent` counts devices whose push service accepted the message, `dropped` the rest. `{ sent: 0, dropped: 0 }` means no device matched: nobody holds the permission, nobody turned notifications on, or the admin is viewing as someone; in tests, `core.notified` shows which devices a call resolved to. A push service that says the device is gone (404 or 410) makes the framework delete it; other failures, a redirect included, are logged and counted on the device. Nothing is retried or queued, and a device that is off gets the message only while `ttl` lasts.
- **A cap against loops**: 30 notifications per person per module per hour. Beyond it they are dropped (and counted in `dropped`), logged once per hour with the person's id.
- **In routes** `c.notify` runs through `waitUntil`: the response doesn't wait for the push services, and you only need to `await` it for the counts. **In jobs and sources** await it. While the admin views the app as someone, it does nothing (`{ sent: 0, dropped: 0 }`).
- **Mistakes** throw a `TypeError` at once, before `notify` returns its promise, so the first test finds them; `.catch()` on the promise doesn't see them, and in a route an uncaught one answers 500. Mistakes are: a title, body, url or tag outside its limits, a `url` that isn't a path (such as `/apps/…`), a permission the module didn't declare, a `to` without `permissions` or `people`, and a notification over the byte limit. In a live source `ctx.notify` never throws, like `ctx.publish`: a wrong call is logged and sends nothing. When the text comes from elsewhere (another system's message), shorten it to the limits yourself.
- **Free plan**: push services cost nothing, but a free Worker may make 50 outgoing requests per invocation, shared by everything the invocation does: the module's own `fetch` calls and every `notify`. So on Cloudflare all `notify` calls of one request, or of one tick of jobs, reach at most 40 devices together, and each call of a live source at most 40; more are dropped and logged. A household doesn't get near it. Encrypting costs some CPU time per device, which counts toward the 10 ms of an invocation on the free plan.
- **Security**: the framework only sends to the browsers' own push services (Google, Apple, Mozilla, Microsoft) over HTTPS and never follows a redirect, so a device can't make the server post to another address, such as one on the home network. Messages are encrypted for each device (RFC 8291) and signed with the instance's key (VAPID, RFC 8292); no dependency is involved.

## Remote modules

A remote module is a module whose routes run in a separate service: written in another language, running on a computer at home, or deployed on its own. Housekey stays the front door: it checks the session, the permission, the origin and view-as exactly as for an in-process module, then forwards the request to the service with a short-lived signed token that says who the person is. The service has no access to Housekey's database and needs no secret from it: it verifies the token with Housekey's public key.

### Declaring one

Remote modules go in the same `modules` list in `src/modules.ts`. Declare one in a single file such as `modules/lights.ts` (it needs no workspace of its own: it has no dependencies besides `@housekey/core`, no tables and no tests) and import it with a relative path:

```ts
// modules/lights.ts
import { remoteModule } from '@housekey/core';

export const lights = remoteModule({
  id: 'lights',
  name: 'Lights',
  permissions: [
    { id: 'lights.read', description: 'See which lights are on.' },
    { id: 'lights.switch', description: 'Switch lights on and off.' },
  ],
  target: { secret: 'LIGHTS_URL' },
});
```

```ts
// src/modules.ts
import { house } from 'house-module';
import { lights } from '../modules/lights';

export const modules = [house, lights];
```

- **`id`, `name`, `permissions`**: as for any module (same id rules, reserved ids and duplicate check; permission ids start with `<id>.`); the permissions appear in the admin role editor. A remote module has no migrations and no routes of its own.
- **`target`**: where the service is.
  - a URL, `"https://lights.example.com/api"` (or `{ url: "…" }`). Requests to `/api/lights/<rest>` go to `https://lights.example.com/api/<rest>`.
  - `{ secret: "LIGHTS_URL" }`: the URL is the value of a module secret, so it doesn't have to be in your repository. The secret is added to the module's secrets for you; list it in `secrets` only to describe it in your own words. It is a remote module's only secret: Housekey sends no secrets to a remote service, so any other declared secret is refused at startup. While it isn't set, the module answers 503 `module_unconfigured`, as described under [Secrets](#secrets). List it in `.dev.vars.example` and `cloudflare.bindings` like any secret, so the Deploy form asks for it ([Secrets](#secrets)).
  - `{ binding: "LIGHTS" }`: a Cloudflare service binding to another Worker (Cloudflare only). Add it to `wrangler.jsonc`: `"services": [{ "binding": "LIGHTS", "service": "my-lights-worker" }]`. The other Worker sees requests for `https://lights.housekey.internal/<rest>`. If the Worker has no such binding, the module answers 503 `module_unconfigured` and the log names it. In local dev, if the bound Worker isn't running, wrangler answers 503 itself ("Worker … not found"); start it. On Node a binding target stops the server at startup with a message to use a URL. See [With a service binding](#with-a-service-binding).
- **URL rules**: `https:` is required. Plain `http:` is accepted for `localhost`, loopback addresses and private addresses written as such (`http://192.168.1.20:8123`, `http://10.0.0.5`, `http://[fd00::5]`); `allowHttp: true` allows plain `http:` to any host: use it for a home network name (`http://homeassistant.local:8123`), a Compose service name or a Tailscale address (Tailscale's 100.64.0.0/10 and Compose service names need it too), and only when you vouch that the path never leaves networks you trust. Link-local addresses (169.254.0.0/16, fe80::/10) are never accepted without it. The token is valid for a minute, but anyone who reads it on the network can use it in that minute, so use HTTPS wherever the path leaves your home network. The URL may not contain a user name, password, query or fragment.
- **Where the service can be**: a Worker on Cloudflare can only reach addresses on the internet. A service at home then needs a public HTTPS address, for example through Cloudflare Tunnel. The Node server at home can use a LAN address.
- **`permission`**: what a person needs before anything is forwarded. When absent, any one of the module's declared permissions is enough; set it to one of them to require that one, or to `"signed-in"` for anyone with a session (required when the module declares no permissions). The service decides the rest from the token's `permissions`.
- **`clientIp: true`**: put the visitor's IP address in the token (`ip`, `null` when unknown). See [Client IP](#client-ip) for what it is worth.
- **`timeoutMs`**: how long the service gets to send its response headers (default 5000, at most 60000).
- **`maxBodyBytes`**: the largest request body forwarded (default 1 MiB, at most 16 MiB).

### What is forwarded

- The method (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`; others get 404), the rest of the path after `/api/<id>`, the query string, and the body.
- Only these headers from the browser: `Accept`, `Accept-Language`, `Content-Type`, `Content-Language`, `If-Match`, `If-None-Match`, `If-Modified-Since`, `If-Unmodified-Since`, `If-Range`, `Range` and `User-Agent`. Cookies, `Authorization`, `X-Forwarded-*`, `Forwarded`, `CF-*`, Housekey's own `X-HK-*` headers and anything else are never forwarded, so the service can trust no header except the token. Put other data in the query or the body. The HTTP client adds its own transport headers (`Host`, `Accept-Encoding` and `Connection`, plus `CF-Worker` on Cloudflare and `Sec-Fetch-Mode` on Node).
- `Authorization: Bearer <token>`, Housekey's token.
- Paths that could leave the target's base path are refused with 404 and never forwarded: dot segments (also percent-encoded), encoded slashes and backslashes (`%2F`, `%5C`), backslashes, empty segments (`//`), segments made only of dots once a `;…` part is removed (`..;`), and double-encoded `%252e`, `%252f`, `%255c`.
- Redirects are never followed.

The service's answer comes back with its status and body. Only these response headers pass: `Content-Type`, `Content-Language`, `Content-Disposition`, `Content-Range`, `Accept-Ranges`, `ETag`, `Last-Modified` and `Retry-After`; `Set-Cookie`, `Cache-Control`, CORS, `Location` and security headers from the service are dropped, so it can't set cookies or change the rules on Housekey's site. Then the framework's API headers apply as for every module response (`private, no-store`, `nosniff`, a sandboxing Content Security Policy). A `304` passes; other redirects (3xx), and a `401` or `407` (the service refused Housekey's token), become 502, and the server log says which. WebSocket upgrades are not supported.

### The token

A JWT (JSON Web Token) signed with ES256 (ECDSA P-256 with SHA-256). Its header is `{ "alg": "ES256", "typ": "JWT", "kid": "<key id>" }`; its claims:

| claim | value |
|---|---|
| `iss` | Housekey's address as the person used it, such as `https://home.example.com` |
| `aud` | the module id, such as `lights` |
| `sub` | the person's id |
| `name` | the person's display name |
| `permissions` | the person's permissions that start with `<id>.` (only this module's, never the rest) |
| `viewAs` | `true` while an admin views the app as this person: then only `GET` and `HEAD` arrive, and the service must not write |
| `iat`, `exp` | issued at and expiry, in seconds; `exp` is `iat` + 60 |
| `jti` | a random id, different for every request |
| `ip` | only with `clientIp: true`: the visitor's IP address, or `null` |

`iss` is the address the person used. Open Housekey at one address: `http://localhost:8787`, not `127.0.0.1` (which `wrangler dev` prints), and on Cloudflare turn off `workers.dev` once you use your own domain (see [Choose your address before setup](https://github.com/UseHousekey/housekey-starter#choose-your-address-before-setup) in the starter). A service then needs only that one issuer.

While an admin views the app as someone, the token describes the viewed person; it never names the admin. It never contains a session id, a cookie or a setting.

The public keys are at `GET /api/hk/jwks` (no session needed; `Cache-Control: public, max-age=300`), in the standard JWK Set format: `{ "keys": [{ "kty": "EC", "crv": "P-256", "x": "…", "y": "…", "kid": "…", "alg": "ES256", "use": "sig" }] }`. Like the rest of the API it answers 503 `setup_required` until setup is complete. Housekey creates the key the first time a remote module or this URL needs it and stores it in its database (in `hk_meta`), so it is backed up with the database and needs no setup. Anyone with access to the database could sign tokens, which is no more than that access already allows. Fetch the key set by `kid`, and fetch again when a token names a `kid` you don't know, at most every 30 seconds, so a future key change works without a restart. A service next to Housekey may fetch the key set from an internal address (`http://housekey:8787/api/hk/jwks`); `iss` stays the address people open. Whoever can change the key set on its way can forge tokens, so fetch it only over a path you trust.

### Verifying the token

Check, on every request:

- the signature, with the key from `/api/hk/jwks` whose `kid` the header names;
- the algorithm is **ES256**, fixed in your code: never take it from the token (a token with `alg: none`, or HS256 keyed with the public key, must fail);
- `iss` is your Housekey address and `aud` is your module id: a token for another module must not work for yours;
- `exp` (and `iat`) with a small clock skew, at most a few tens of seconds.

**TypeScript**, without packages (Web Crypto, so it also runs in a Worker): `examples/services/hello/src/verify.ts` does all of the above and caches the key set:

```ts
import { jwksKeys, verifyToken, TokenError } from './verify.ts';

const keys = jwksKeys('https://home.example.com/api/hk/jwks');

async function who(request: Request) {
  const token = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!token) return null;
  try {
    return await verifyToken(token, { issuer: 'https://home.example.com', audience: 'lights', keys });
  } catch (err) {
    if (!(err instanceof TokenError)) throw err;
    console.warn(`token refused: ${err.message}`);
    return null;
  }
}
```

The same with the [`jose`](https://github.com/panva/jose) package:

```ts
import { createRemoteJWKSet, jwtVerify } from 'jose';

const jwks = createRemoteJWKSet(new URL('https://home.example.com/api/hk/jwks'));
const { payload } = await jwtVerify(token, jwks, {
  issuer: 'https://home.example.com',
  audience: 'lights',
  algorithms: ['ES256'],
  clockTolerance: 30,
});
```

**Python**, with [PyJWT](https://pyjwt.readthedocs.io/) 2.8 or later (`pip install "pyjwt[crypto]"`):

```python
import time
import jwt

HOUSEKEY = "https://home.example.com"
MODULE_ID = "lights"
jwks = jwt.PyJWKClient(f"{HOUSEKEY}/api/hk/jwks", lifespan=300, headers={"User-Agent": "lights-service"})
last_refresh = 0.0

def signing_key(token: str):
    global last_refresh
    kid = jwt.get_unverified_header(token).get("kid")
    keys = {k.key_id: k for k in jwks.get_signing_keys()}
    # PyJWKClient refetches on every unknown kid; at most every 30 s, so made-up kids can't flood Housekey.
    if kid not in keys and time.monotonic() - last_refresh > 30:
        last_refresh = time.monotonic()
        keys = {k.key_id: k for k in jwks.get_signing_keys(refresh=True)}
    return keys.get(kid)

def who(authorization: str | None) -> dict | None:
    if not authorization or not authorization.startswith("Bearer "):
        return None
    token = authorization.removeprefix("Bearer ")
    try:
        key = signing_key(token)
        if key is None:
            return None
        return jwt.decode(
            token,
            key.key,
            algorithms=["ES256"],
            audience=MODULE_ID,
            issuer=HOUSEKEY,
            leeway=30,
            options={"require": ["exp", "iat", "sub"]},
        )
    except jwt.PyJWTError:
        return None
```

**C#**, ASP.NET Core with `Microsoft.AspNetCore.Authentication.JwtBearer`. Housekey has no OpenID discovery document, so the keys come from the JWK Set directly:

```csharp
using System.Security.Claims;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.IdentityModel.Tokens;

var housekey = Environment.GetEnvironmentVariable("HOUSEKEY_ORIGIN") ?? "https://home.example.com";
var jwks = new HousekeyKeys($"{housekey}/api/hk/jwks");

var builder = WebApplication.CreateBuilder(args);
builder.Services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme).AddJwtBearer(options =>
{
    options.MapInboundClaims = false;
    options.TokenValidationParameters = new TokenValidationParameters
    {
        ValidIssuer = housekey,
        ValidAudience = Environment.GetEnvironmentVariable("MODULE_ID") ?? "lights",
        ValidAlgorithms = [SecurityAlgorithms.EcdsaSha256],
        IssuerSigningKeyResolver = (_, _, kid, _) => jwks.Get(kid),
        RequireExpirationTime = true,
        ClockSkew = TimeSpan.FromSeconds(30),
    };
});
builder.Services.AddAuthorization();

var app = builder.Build();
app.UseAuthentication();
app.UseAuthorization();
app.MapGet("/", (ClaimsPrincipal user) =>
{
    var name = user.FindFirstValue("name");
    var permissions = user.FindAll("permissions").Select(c => c.Value);
    return Results.Json(new { message = $"Hello {name}, you may: {string.Join(", ", permissions)}" });
}).RequireAuthorization();
app.Run();

// Keeps Housekey's public keys for five minutes, and fetches again at most every 30 seconds for an unknown key id or after a failure.
class HousekeyKeys(string url)
{
    readonly HttpClient http = new();
    JsonWebKeySet? keys;
    DateTime fetched;

    public IEnumerable<SecurityKey> Get(string kid)
    {
        lock (http)
        {
            var age = DateTime.UtcNow - fetched;
            var unknown = keys?.Keys.All(k => k.Kid != kid) ?? true;
            if (age > TimeSpan.FromMinutes(5) || (unknown && age > TimeSpan.FromSeconds(30)))
            {
                fetched = DateTime.UtcNow;
                try { keys = new JsonWebKeySet(http.GetStringAsync(url).GetAwaiter().GetResult()); }
                catch (HttpRequestException) { }
            }
            return keys?.GetSigningKeys() ?? [];
        }
    }
}
```

`permissions` arrives as one claim per permission (`user.FindAll("permissions")`); `viewAs` as the string `"true"` or `"false"`.

### Limits and errors

| status | `error` | when |
|---|---|---|
| 401 | `unauthenticated` / `revoked` | no valid session; nothing is forwarded |
| 403 | `forbidden` | the person lacks the module's permission; nothing is forwarded |
| 403 | `bad_origin`, `view_as_read_only` | as for every module |
| 404 | `not_found` | a path that could leave the target, or a method other than the six above |
| 413 | `payload_too_large` | the body is over `maxBodyBytes`; nothing is forwarded |
| 502 | `upstream_unavailable` | the service can't be reached (network, DNS, TLS), answered with a redirect, or refused the token (401/407) |
| 503 | `module_unconfigured` | the target secret isn't set or isn't a usable URL, or the service binding is missing |
| 504 | `upstream_timeout` | no response headers within `timeoutMs` |

The timeout covers the time until the service's response headers arrive; the body then streams through without a framework limit. Error bodies never contain the target URL (it may be a secret), the token or the service's own error text; the server log names the module and the reason, without the URL. The service's own 4xx and 5xx answers (other than 401 and 407) pass through unchanged.

### Security notes

- **Check `aud` and pin the algorithm.** Without the audience check, a token for one module works at every other service that trusts the same Housekey.
- **Trust nothing but the token.** Housekey removes every other identity header, but someone who reaches the service directly can send any header they like. Keep the service reachable only through Housekey (a private network, a firewall rule, a service binding), or at least make sure it accepts nothing without a valid token.
- **Replays.** A token can be used again until it expires, a minute later. For actions that must happen once (opening a door), remember each `jti` until the token's `exp` plus the clock skew you allow (90 seconds with the 30-second leeway used above) and refuse repeats.
- **`viewAs` requests only read.** Housekey refuses every method but `GET` and `HEAD` during view-as before forwarding; as with in-process modules, `GET` handlers must not write.
- **HTTPS.** The token is a bearer credential: use HTTPS everywhere the request leaves your home network or the machine.

### On Docker Compose

A service next to Housekey in the Compose file runs as another service on the `web` network, with a **fixed** address. Without one it can take Caddy's `.2`, which `TRUSTED_PROXIES` trusts, and could then choose its own client IP. Give it no `ports:`, so only Housekey reaches it. Add it under `services:` in your `compose.yaml`, next to `housekey` and `caddy`. For the [hello example](#example-hello), first copy the `src` folder of this repository's `examples/services/hello` to `services/hello/src` in your instance:

```yaml
  hello:
    image: node:24-alpine
    command: node /srv/src/server.ts
    volumes: ["./services/hello:/srv:ro"]
    environment: { HOUSEKEY_ORIGIN: "https://${HOUSEKEY_DOMAIN}", JWKS_URL: "http://housekey:8787/api/hk/jwks" }
    networks: { web: { ipv4_address: "${HOUSEKEY_NETWORK:-10.83.47}.4" } }
```

- The network is a `/29`, with room for three more services after Caddy (`.2`) and Housekey (`.3`): `.4`, `.5` and `.6`. For more, change `/29` to `/28` under `networks:` in `compose.yaml` (`.4` to `.14`); Caddy keeps `.2`, so `TRUSTED_PROXIES` stays the same. Run `docker compose down` and `docker compose up -d` to recreate the network; your data stays in its volumes.
- The module uses `target: { secret: 'HELLO_URL' }, allowHttp: true`, with `HELLO_URL: http://hello:8790` under the `housekey` service's `environment:`. Inside a container, `localhost` is the container itself.
- `HOUSEKEY_ORIGIN` is the same address as `PUBLIC_ORIGIN` (the tokens' `iss`); `JWKS_URL` lets the service fetch the keys inside the network.
- A service on the Docker host instead: `http://host.docker.internal:8790` (Docker Desktop; on Linux add `extra_hosts: ["host.docker.internal:host-gateway"]` to the `housekey` service), also with `allowHttp: true`.

### With a service binding

On Cloudflare the service can be a Worker of its own, which Housekey calls through a service binding. `examples/services/hello/src/worker.ts` and `examples/services/hello/wrangler.jsonc` in this repository are the hello service as such a Worker; for the commands below, copy that folder's `src` and `wrangler.jsonc` to `services/hello` in your instance.

- Add the binding to your instance's `wrangler.jsonc`: `"services": [{ "binding": "HELLO", "service": "housekey-hello" }]`.
- The Node server can't use a binding, so `src/modules.ts`, which both entries load, declares the module with a URL target, and `src/worker.ts` swaps in a copy with the binding target:

  ```ts
  // src/modules.ts
  import { remoteModule, type RemoteModuleOptions } from '@housekey/core';
  import { house } from 'house-module';

  export const helloOptions: RemoteModuleOptions = {
    id: 'hello',
    permissions: [{ id: 'hello.greet', description: 'Be greeted by the example service.' }],
    target: { secret: 'HELLO_URL' },
  };
  export const hello = remoteModule(helloOptions);
  export const modules = [house, hello];
  ```

  ```ts
  // src/worker.ts
  import { createWorker } from '@housekey/cloudflare';
  import { remoteModule } from '@housekey/core';
  import { apps } from './generated/registry';
  import { hello, helloOptions, modules } from './modules';

  const helloViaBinding = remoteModule({ ...helloOptions, target: { binding: 'HELLO' } });

  export default createWorker({ apps, modules: modules.map((m) => (m === hello ? helloViaBinding : m)) });
  ```
- Local development: `npm run dev -- -c wrangler.jsonc -c services/hello/wrangler.jsonc` runs both Workers in one session, or run `npx wrangler dev -c services/hello/wrangler.jsonc --port 8791` in a second terminal.
- Deploy the service Worker (`npx wrangler deploy -c services/hello/wrangler.jsonc`) with its `HOUSEKEY_ORIGIN` set to your address.
- Its configuration has `workers_dev: false` and no routes, so it is not reachable from the internet, only through the binding. The `global_fetch_strictly_public` compatibility flag lets it fetch Housekey's key set through Housekey's public address even though both Workers are on the same account.

### Example: hello

`examples/services/hello` is a small TypeScript service without dependencies, covered by the tests. It verifies the token with `verify.ts` and answers `GET /` with `{"message": "Hello Alice, you may: hello.greet", …}`; `GET /headers` lists the header names it received, and `/echo` returns the method, path, query and body. It has no `package.json`: a copy outside this repository needs only Node 22.19 or later (and `@types/node` to type-check it). To try it against a local instance:

1. Add the module to `src/modules.ts`:

   ```ts
   import { remoteModule } from '@housekey/core';
   import { house } from 'house-module';

   const hello = remoteModule({
     id: 'hello',
     permissions: [{ id: 'hello.greet', description: 'Be greeted by the example service.' }],
     target: { secret: 'HELLO_URL' },
   });

   export const modules = [house, hello];
   ```

   and give someone a role with `hello.greet` (admin section → Roles, or `npm run seed:local -- my-seed.json` with a role that has `hello.greet`; add `--database .data/housekey.db` for Node).
2. In a clone of this repository (`git clone https://github.com/UseHousekey/housekey`; the service needs no `npm install`), start the service (Node 22.19 or later runs the TypeScript file directly), with `HOUSEKEY_ORIGIN` set to the address you open Housekey at:

   ```sh
   HOUSEKEY_ORIGIN=http://localhost:8787 PORT=8790 node examples/services/hello/src/server.ts
   ```

3. Start Housekey on `http://localhost:8787` (open it at `localhost`, not `127.0.0.1`) with `HELLO_URL=http://localhost:8790`: for `npm run dev` (Cloudflare), put that line in `.dev.vars`; for Node, `npm run build:node`, then `HELLO_URL=http://localhost:8790 HOUSEKEY_INSECURE_LOCAL=1 npm run start:node`.
4. Signed in as that person, open `/api/hello` in the browser.

## Shared data

For household-wide data (a shared shopping list), drop the `person_id` filter and authorise by permission. Store who added something as a person id (`added_by TEXT REFERENCES hk_person(id) ON DELETE SET NULL`), and resolve names when reading, with a join on `hkPerson` (alias the columns inside `db.batch`).

`hkPerson`, exported by `@housekey/core`, is the only framework table a module may use in queries. It is read-only: never write to it. Only its `id`, `name` and `disabledAt` columns are stable; every other framework table is internal and may change in any release. The admin can delete a person once they are disabled. The framework then deletes the `hk_person` row, and the foreign keys to it decide what happens to your rows (below). Rows that hold a person id without a foreign key stay as they are: what they mean once the person is gone is your module's concern, so prefer a foreign key.

## Tables and migrations

- Tables, indexes, triggers and views must be named `<id>_...` (for example `notes_note`), also when renamed with `ALTER TABLE … RENAME TO`, and indexes and triggers may only be created on the module's own tables.
- A foreign key to `hk_person` must say what happens when the person is deleted: `ON DELETE CASCADE` for data that belongs to the person (their notes), which is deleted with them, `ON DELETE SET NULL` for shared data that stays (a list someone created), which keeps its rows without the reference. Foreign keys are enforced on both Cloudflare D1 and Node. drizzle-kit's `ON UPDATE no action ON DELETE cascade` form is accepted.
- A migration's `sql` may contain several statements separated by a line `--> statement-breakpoint` (drizzle-kit's output format). Each statement runs separately; put exactly one statement between breakpoints. A trigger body (`BEGIN … END`) counts as part of its `CREATE TRIGGER` statement.
- Allowed statements: `CREATE TABLE`, `CREATE INDEX`, `CREATE TRIGGER`, `CREATE VIEW`, `ALTER TABLE`, `DROP`, `INSERT`, `REPLACE`, `UPDATE` and `DELETE`, each on the module's own objects. Rejected:
  - any other statement;
  - creating or changing an object without the `<id>_` prefix, or in another schema (`temp.`);
  - temporary objects (`CREATE TEMP …`): they vanish with the connection while the migration stays recorded, and D1 refuses them;
  - any name starting with `hk_` or `sqlite_`, quoted or not and also as a string, except a foreign key `REFERENCES hk_person`;
  - `PRAGMA`, `ATTACH`, `DETACH` and transaction control (`BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`): each migration already runs in its own transaction. Plan schema changes so they need no `PRAGMA`, for example add a new table, copy the data, and drop the old table in a later release.
- Not checked: what a statement reads (sub-selects on other modules' tables), the statements inside a trigger body, and anything the module does through `db` at runtime.
- Migrations run automatically after the framework's own, each atomically, recorded as `<id>/<migration id>` (for example `notes/0001_init`). They are forward-only: never edit or remove an applied migration.
- **A failing migration stops the instance**: every request answers 500 until a fixed release is deployed. Migrations that depend on existing data (copying, converting, adding a `UNIQUE` index) can fail on real data that your test data doesn't have: test them against a copy (`wrangler d1 export` gives you one).
- **Stay compatible with the previous release.** During a deploy, old and new code briefly run against the same database. Add columns and tables first; drop or rename only in a later release, once no running code uses them, and make new columns nullable or give them a default. Make every change to existing rows in a migration, not in code that fixes them later. Add no new constraints, unique indexes, triggers or restricting foreign keys on data your previous release writes, and let new code handle rows without the new values: the previous release, or an owner who goes back to it, keeps writing such rows. Then owners can skip versions of your module and go back one version, as described for the framework under [Migrations](architecture.md#migrations).
- Removing a module from an instance leaves its tables and its recorded migrations in place; adding it again continues where it was.

### Writing migrations with drizzle-kit

You can define tables with Drizzle's `sqliteTable` and let `drizzle-kit generate` write the SQL. Point it at a schema file with only the module's tables, and write the foreign key to `hk_person` in SQL rather than with `.references(() => hkPerson.id)`. Paste each generated file into a migration entry, `--> statement-breakpoint` lines included. The framework doesn't read drizzle-kit's journal; the `migrations` list is the only source.

## Testing a module

`@housekey/testing` (a devDependency) gives a module's tests a complete Housekey instance on Node with an in-memory SQLite database, in any test runner: `makeCore({ modules })`, `joinAs(core, 'Alice', { permissions: ['notes.read'] })`, `makeAdmin`, `adminApi`, `cookieHeader` and `ORIGIN`. All instances in one test process share the database and every `makeCore` call empties it, so use one instance at a time. `core.db` is the database and `core.clock.advance(ms)` moves the instance's clock (not `Date.now()`). Pass secrets as `makeCore({ modules, secrets: { LIGHT_HA_TOKEN: 'test-token' } })` (nothing is set otherwise, so a module with secrets answers 503); `core.request(path, init, { clientIp })` sets the client IP of one request (`203.0.113.7` by default, `null` for unknown). For live updates, `core.published` lists every event routes published (`{ topic, data, to }`), and `await core.live.connect(person)` opens a socket through the real upgrade checks: `socket.subscribe('notes.changes')`, `socket.frames` (parsed), `await socket.waitFor((frame) => …)` for what a source sends later, and `socket.closed`. A source starts as in production; its restarts and the 60 seconds before it stops follow `core.clock.advance(ms)`. End such a test with `core.live.close()`. For a route guarded by a secret, `callSecretRoute(core, '/api/doorbell/ring', { bearer: value, json: { … } })` calls it as another system would (no cookie, no `Origin`; leave `bearer` out to send none, `clientIp` for the rate limit), and `bearerHeader(value)` gives the header for `core.request`. For jobs, `await core.jobs.tick()` runs the tick at `core.clock`'s time, as in production (claims, `every`, `at`), and resolves with the `module/job` names that ran; set `core.clock.now` or call `core.clock.advance(ms)` between ticks, and pass `makeCore({ timeZone: 'Europe/Amsterdam' })` for the `TIMEZONE` variable (UTC otherwise). `await core.jobs.run('doorbell', 'cleanup')` runs one job at once, due or not, after the pending migrations as the tick does, and rejects with what it threw (or, without running it, when a required secret of the module is not set). To try a job in a running instance, `npm run start:node` ticks by itself; under `wrangler dev`, `curl http://localhost:8787/cdn-cgi/local/scheduled` runs one tick. What jobs and secret routes publish lands in `core.published` too. For notifications, `const phone = await core.push.subscribe(alice)` turns them on for Alice's device as the browser would (nothing is sent over the network), `await phone.received()` decrypts what reached it, `core.notified` lists every `notify` call that was sent (not during view-as, not one that threw) with its checked options, the devices it was meant for (person, session, payload, and the push service's status or why it wasn't sent, such as `capped`) and the counts, and `core.push.answer(410)` makes the push services answer differently; `makeCore({ pushDeviceLimit: 40 })` models Cloudflare's limit per request. For a remote module, `makeCore({ modules, fetch })` lets the test answer for the service (`fetch` receives each forwarded `Request`), and `services: { LIGHTS: { fetch } }` stands in for Cloudflare service bindings. The notes module's tests (`examples/modules/notes/test` in this repository) show how, and so do the tests of the starter's `modules/house`.

## A module in its own repository

A module doesn't have to live in your instance. In a repository of its own it can be used by several instances, or by other households, and installed like any npm package: from the npm registry or straight from a git repository.

### The package

```json
{
  "name": "housekey-chores",
  "version": "1.0.0",
  "license": "MIT",
  "type": "module",
  "exports": {
    ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" }
  },
  "files": ["dist"],
  "peerDependencies": {
    "@housekey/core": "^0.1.0"
  },
  "devDependencies": {
    "@housekey/build": "^0.1.0",
    "@housekey/testing": "^0.1.0",
    "typescript": "7.1.2",
    "vitest": "5.1.2"
  },
  "scripts": {
    "build": "tsc",
    "prepare": "npm run build",
    "check": "housekey-build check-modules src/index.ts",
    "test": "vitest run"
  }
}
```

- **Built JavaScript with types.** Publish compiled `.js` and `.d.ts` files, not the TypeScript source. Node refuses to run TypeScript inside `node_modules` (for example in an owner's `node --test` tests), and an instance's type check would check your source with the owner's compiler settings; bundlers and Vitest cope with either, but built files work everywhere. A `tsconfig.json` with `"module": "NodeNext"`, `"rootDir": "src"`, `"outDir": "dist"`, `"declaration": true` and `"include": ["src"]` does it; NodeNext makes relative imports end in `.js`, so the compiled files also run in plain Node. (The module workspaces inside an instance can point `exports` at `src/index.ts`, as the notes module does: npm links them from their own folder rather than installing them into `node_modules`, and they are checked with the instance's own settings anyway.)
- **`prepare`** builds `dist` before `npm publish`, and also when someone installs the module from git, so `dist` doesn't need to be committed.
- **`@housekey/core` is a peer dependency**, with the Housekey versions you tested, so the module uses the instance's copy; add a range when you have tested a new minor version (`"^0.1.0 || ^0.2.0"`, see [Versions and migrations](#versions-and-migrations)). npm installs it for your own development along with `@housekey/testing`. Import Drizzle from the core, as above, and nothing from the core's internal entry points.
- **Pick a distinctive `id`.** It is the module's address (`/api/<id>`), the prefix of its tables and of its secrets, and two modules with the same id stop the instance. Changing it later leaves the existing data behind in the old tables. Say in your README which id, permissions and secrets the module uses.

### Tests and checks

Test the module with `@housekey/testing`, as described under [Testing a module](#testing-a-module); Vitest needs no configuration for it, and `node --test` works too (see the [testing package's README](../packages/testing/README.md)). `npm run check` runs the same portability check an instance's build runs ([Runs on every platform](#runs-on-every-platform)): it fails on Cloudflare or Node imports, and on any import it cannot resolve. Run `npm run check`, `npm test` and `npm run build` in your CI before every release.

### Installing it in an instance

In the instance:

```sh
npm install housekey-chores                             # from npm
npm install github:alice/housekey-chores#v1.0.0         # from a git repository, at a tag
```

Then add it to `src/modules.ts` (`import { chores } from 'housekey-chores';`), run `npm run build` and `npm test`, and commit `package.json` and `package-lock.json`. The build stops when the module doesn't support the instance's Housekey version or imports something that doesn't run on every platform. From git, npm clones the repository, installs its development dependencies and runs its `prepare` script; name a tag or a commit after `#`, and the lock file records the exact commit. The deploy build installs it again, so the repository must be reachable without signing in (a public repository), unless you give the build access yourself. Update a git dependency by changing its tag and running `npm install` again; a module from npm comes along in Dependabot's pull request for other dependencies.

Grant the module's permissions to a role in the admin section, and set its secrets as described under [Secrets](#secrets).

### Versions and migrations

- The module has its own version number, independent of Housekey's. Follow semantic versioning, and say in a changelog what owners must do for a release (a new secret to set, a new permission to grant).
- When a new minor version of Housekey comes out (0.2 after 0.1), test the module with it, widen the peer range (`"^0.1.0 || ^0.2.0"`) and release. Until then, an instance with your module can't move to that version: npm warns, `npm ci` fails, `housekey-build` stops and names your module, and `npm run update-housekey` puts the previous version back.
- Migrations follow [Tables and migrations](#tables-and-migrations). They are recorded per module (`chores/0001_init`), never edited or removed once released, and each release stays compatible with the one before, so owners can skip versions of your module and go back one.

### Trust

Installing a module gives its author your server. Its code runs with full access to the database, sessions and passkeys included ([Trust model](#trust-model)), on every request. npm also runs a package's install scripts when it is installed: on your computer, in the Cloudflare build, which holds a token that can deploy, and in the Docker build. So:

- install only modules whose author you trust, and read the code;
- install a fixed version (`npm install --save-exact housekey-chores@1.0.0`, or a git tag or commit), commit the lock file, and read what changed before you take an update;
- prefer modules with few dependencies and no install scripts (`npm view housekey-chores dependencies scripts` shows both).

## Example: notes

`examples/modules/notes` in this repository is a complete module, used by the notes app (`examples/apps/notes`):

- table `notes_note` (foreign key to `hk_person` with `ON DELETE CASCADE`) and an index on `(person_id, updated_at)`;
- permissions `notes.read` and `notes.write`, with English and Dutch labels;
- `GET /api/notes` lists the person's own notes, `POST /api/notes` creates one (201), `PUT /api/notes/:id` edits and `DELETE /api/notes/:id` deletes one (204). Every query filters on `ctx.person.id`, so another person's note answers 404;
- a note body is a non-empty string of at most 4 KB in UTF-8 (413 `payload_too_large` above that), and the list returns the 500 most recently changed notes;
- live topic `notes.changes` (permission `notes.read`): after each write the module calls `c.publish('notes.changes', { id }, { to: [c.person.id] })`, and the app loads the list again, so a note added on the phone shows on the tablet.

In outline:

```ts
import type { HousekeyModule } from '@housekey/core';

export const notes: HousekeyModule = {
  id: 'notes',
  name: { en: 'Notes', nl: 'Notities' },
  permissions: [
    { id: 'notes.read', label: 'Read notes', description: 'See their own notes.' },
    { id: 'notes.write', label: 'Write notes', description: 'Create, edit and delete their own notes.' },
  ],
  migrations: [{ id: '0001_init', sql: 'CREATE TABLE notes_note (…)' }],
  routes(r) {
    r.get('/', { permission: 'notes.read' }, async (c) => c.json({ notes: await listNotes(c.db, c.person.id) }));
    r.post('/', { permission: 'notes.write' }, async (c) => {
      const input = await c.readJson<{ body?: unknown } | null>({ maxBytes: 4096 * 6 + 1024 });
      const body = input?.body;
      if (typeof body !== 'string' || !body.trim()) return c.error(400, 'invalid_body');
      return c.json({ note: await createNote(c.db, c.person.id, body) }, 201);
    });
  },
};
```

Modules are wired up in `src/modules.ts`, which both `src/worker.ts` (Cloudflare) and `src/server.ts` (Node) load. In the starter it lists the example module:

```ts
import { house } from 'house-module';

export const modules = [house];
```

To add your own module, put it in `modules/<name>` with its own `package.json` (run `npm install` once so the workspace is linked), import it in `src/modules.ts`, add it to the list and deploy; the [starter's README](https://github.com/UseHousekey/housekey-starter#your-own-module) walks through it. Removing a module leaves its tables in place; roles that still grant its permissions show them in the role editor as "not declared by a module".
