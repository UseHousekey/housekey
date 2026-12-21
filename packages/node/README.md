# @housekey/node

Runs Housekey on Node.js 22.19 or later, with one SQLite file as the database. For Docker and your own server, behind a reverse proxy that handles HTTPS.

```ts
import { startNodeServer } from '@housekey/node';
import { apps } from './generated/registry';

await startNodeServer({ apps, modules: [] });
```

[`@housekey/build`](https://www.npmjs.com/package/@housekey/build) writes `generated/registry.ts` and the static files, and `housekey-build server` bundles this entry into one file. Live updates run in the same process, on the same port (`/api/hk/live`); a reverse proxy must pass WebSocket upgrades through, which Caddy and Traefik do by default (nginx needs the `Upgrade` and `Connection` headers set). Other upgrade requests are answered with 400. Module jobs run from a timer just after each full minute while the server listens; shutting down aborts their `signal`. A job the process is still running is never started again, even when it ignores its `signal` past 15 minutes. Daily jobs use the time zone stored at setup, or `TIMEZONE` (such as `Europe/Amsterdam`; an unknown zone stops the server at startup). The settings, such as `PUBLIC_ORIGIN` and `DATABASE_PATH`, are environment variables; the [starter's README](https://github.com/UseHousekey/housekey-starter#without-docker) lists them.

Part of [Housekey](https://github.com/UseHousekey/housekey), a small self-hosted home for the web apps of your family. All `@housekey/*` packages are released together with one version number; use the same version of each.
