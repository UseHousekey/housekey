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
| `--template <name>` | Start from a named template instead of the plain starter (see [Named templates](#named-templates)). |
| `--template <path>` | Use a starter folder or `.tar.gz` file instead of downloading it. From a folder it copies what git would commit (or, outside git, everything the starter's `.gitignore` doesn't exclude), never `.npmrc`, `.dev.vars` or `.env` files. A path that is just a template's name needs `./` in front, for example `--template ./home-assistant` for your own folder of that name. |

Without a terminal (in a script) it asks nothing and does neither unless told to.

The download only goes to the starter's archives (or a named template's) on `codeload.github.com` over HTTPS, and for a named template to `registry.npmjs.org` for its version. Behind a proxy, Node uses `HTTPS_PROXY` only when `NODE_USE_ENV_PROXY=1` is set as well (Node 22.21 or later). The starter is tagged with every Housekey version (`v0.1.0`). Right after a release that tag can be missing for a while: then it stops, or, when you run it in a terminal without `--yes`, offers the current starter with an earlier Housekey, which `npm run update-housekey` moves up later. The archive is checked before anything is written: no links, no paths outside the folder, and at most 20 MiB packed and 100 MiB unpacked.

## Named templates

`--template <name>` starts from a ready-made instance for a module instead of the plain starter:

| Name | What you get |
|---|---|
| `home-assistant` | The starter with the [Home Assistant module](https://github.com/UseHousekey/housekey-home-assistant) and a home app in place of the starter's Full house app. |

```sh
npm create @housekey@latest my-home -- --template home-assistant
```

It asks the npm registry for the latest version of `@housekey/home-assistant` and downloads the `template` folder of the module's repository at the tag of that version (`v0.1.0`), so the template always matches a released module. The Housekey version is the one that template uses, whichever version of this tool you run. The rest of the archive is checked like a starter archive, but not copied. The version must be a valid version number, the registry is only asked at `registry.npmjs.org`, and the archive only comes from the module's repository on `codeload.github.com`, as for the starter. The module is tagged when it is published, so a missing tag is a mistake to report: it stops, or, in a terminal without `--yes`, offers the template from the module's main branch. Offline, or for a version of your choice, clone the module's repository and use `--template <clone>/template`.

The template needs secrets before it can reach Home Assistant: `HOMEASSISTANT_URL`, `HOMEASSISTANT_TOKEN` and, only for notifications from Home Assistant, `HOMEASSISTANT_NOTIFY_SECRET`. The next steps list every name in the new folder's `.dev.vars.example` (also when the template came from a folder) and say where they go for `npm run dev`, Cloudflare and Docker; the README in the new folder says how to get them. That README also has the template's own Deploy to Cloudflare button, for a start without your computer.

Part of [Housekey](https://github.com/UseHousekey/housekey), a small self-hosted home for the web apps of your family. All `@housekey/*` packages are released together with one version number; use the same version of each.
