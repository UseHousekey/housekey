# @housekey/create

Creates a new [Housekey](https://github.com/UseHousekey/housekey) instance from the [starter](https://github.com/UseHousekey/housekey-starter):

```sh
npm create @housekey@latest my-housekey
```

It downloads the starter for its own Housekey version from GitHub into the new folder `my-housekey` (which must not exist yet or be empty) and sets the package name. It then asks whether to run `npm install` and `git init` (on a branch named `main`), and prints the next steps for Cloudflare and Docker. It creates nothing on GitHub or Cloudflare.

Options go after a separate `--` when you use `npm create`:

```sh
npm create @housekey@latest my-housekey -- --yes
```

Without the `--`, npm takes the options as its own settings and this tool never sees them, so it runs as if you gave none; for `--template` it stops and tells you to add the `--`.

| Option | What it does |
|---|---|
| `--install`, `--no-install` | Run `npm install` afterwards, or don't, without asking. |
| `--git`, `--no-git` | Run `git init` afterwards, or don't, without asking. |
| `-y`, `--yes` | Ask nothing: install and `git init` unless `--no-install` or `--no-git` say otherwise. |
| `--template <path>` | Use a starter folder or `.tar.gz` file instead of downloading it. From a folder it copies what git would commit (or, outside git, everything the starter's `.gitignore` doesn't exclude), never `.npmrc`, `.dev.vars` or `.env` files. |

Without a terminal (in a script) it asks nothing and does neither unless told to.

The download only goes to the starter's archives on `codeload.github.com` over HTTPS. Behind a proxy, Node uses `HTTPS_PROXY` only when `NODE_USE_ENV_PROXY=1` is set as well (Node 22.21 or later). The starter is tagged with every Housekey version (`v0.1.0`). Right after a release that tag can be missing for a while: then it stops, or, when you run it in a terminal without `--yes`, offers the current starter with an earlier Housekey, which `npm run update-housekey` moves up later. The archive is checked before anything is written: no links, no paths outside the folder, and at most 20 MiB packed and 100 MiB unpacked.

Part of [Housekey](https://github.com/UseHousekey/housekey), a small self-hosted home for the web apps of your family. All `@housekey/*` packages are released together with one version number; use the same version of each.
