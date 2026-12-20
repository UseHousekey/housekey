# @housekey/build

Build tool for a Housekey instance. Run in the instance's folder:

| Command | What it does |
|---|---|
| `housekey-build apps` | Runs the `build` script of every npm workspace that has one, such as a Vite app. |
| `housekey-build` | Checks the apps in `housekey.apps.json` and the modules your entry files load, and writes `dist/assets` and `src/generated/registry.ts`. |
| `housekey-build check-size` | Checks the size of the Cloudflare Worker (needs `wrangler`). |
| `housekey-build server` | Bundles `src/server.ts` into `dist/server/server.mjs`, which runs without `node_modules`. |
| `housekey-build check-modules [file...]` | Checks that modules have no Cloudflare or Node imports, also in a repository that holds only a module. |
| `housekey-build seed [file]` | Puts example people in the local development database and prints their invite links. |

`housekey-build --help` lists the options.

Part of [Housekey](https://github.com/UseHousekey/housekey), a small self-hosted home for the web apps of your family. All `@housekey/*` packages are released together with one version number; use the same version of each.
