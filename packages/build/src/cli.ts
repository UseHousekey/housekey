import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { checkBundleSize } from './bundle-size.js';
import { BuildError } from './errors.js';
import { checkModules, instanceEntryFiles } from './portability.js';
import { bundleServer } from './server-bundle.js';
import { checkModuleCompatibility, checkVersions } from './versions.js';
import { updateHousekey } from './update.js';
import { checkWorkerFirst } from './worker-first.js';
import { buildWorkspaces } from './workspaces.js';

const HELP = `housekey-build [command] [options], run in the folder of your Housekey instance

  assets         Builds the static files, the app registry and the service worker, and checks that your
                 modules run on every platform. This is what runs when no command is given.
                   --config <file>    apps file (housekey.apps.json)
                   --out <folder>     static files (dist/assets)
                   --registry <file>  generated app registry (src/generated/registry.ts)
                   --registry-only    write only the registry, which is enough for type checking
  apps           Runs the "build" script of every npm workspace that has one.
  server         Bundles the Node server into one file.
                   [entry] [outfile]  (src/server.ts dist/server/server.mjs)
  check-size     Checks the Cloudflare Worker: that assets.run_worker_first lists every path this
                 Housekey version needs, and the Worker's size.
                   --config <file>    Wrangler configuration (wrangler.jsonc)
  check-modules  Checks that modules have no Cloudflare or Node imports.
                   [file...]          entry files or package folders of modules; default: the
                                      modules src/worker.ts and src/server.ts load
  seed           Puts people in the LOCAL database and prints their invite links. People with the
                 same name as in the file are overwritten and get a new link.
                   [file]             JSON file with roles and people (default: a built-in example)
                   --database <file>  SQLite file of the Node server, instead of wrangler dev's database
                   --base-url <url>   start of the links (http://localhost:8787)
                   --days <1-30>      how long the links are valid (7)
                   --persist-to <folder>, --config <file>  as for wrangler dev
                   --out <file>       also write the links as JSON
                   --force            also seed a database where someone already set up a passkey
  update         Updates every @housekey package in package.json together, within its version range, and
                 says when a newer version with breaking changes exists. Undone when a module doesn't fit.
                   --latest           take the newest version, also when it has breaking changes

Every command takes --root <folder>, the instance's folder (default: the current folder).
housekey-build --version prints the version.`;

const say = (message: string) => console.log(`housekey build: ${message}`);
const sayWarning = (message: string) => console.warn(`housekey build: warning: ${message}`);

interface Arguments {
  root: string;
  positionals: string[];
  flag(name: string): boolean;
  text(name: string): string | undefined;
  /** An option that holds a path, made absolute from the current folder. */
  path(name: string): string | undefined;
}

function parse(args: string[], options: ParseArgsOptionsConfig, maxPositionals: number): Arguments {
  let parsed;
  try {
    parsed = parseArgs({ args, options: { ...options, root: { type: 'string' } }, allowPositionals: true });
  } catch (err) {
    const option = /'(-[^']*)'/.exec((err as Error).message)?.[1];
    throw new BuildError(`${option && (err as { code?: string }).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? `unknown option "${option}"` : (err as Error).message} (see housekey-build --help)`);
  }
  const { positionals } = parsed;
  const values = parsed.values as Record<string, string | boolean | undefined>;
  if (positionals.length > maxPositionals) throw new BuildError(`unexpected argument "${positionals[maxPositionals]}" (see housekey-build --help)`);
  const text = (name: string) => values[name] as string | undefined;
  const path = (name: string) => {
    const value = text(name);
    return value === undefined ? undefined : resolve(value);
  };
  return { root: path('root') ?? process.cwd(), positionals, flag: (name) => values[name] === true, text, path };
}

const string = { type: 'string' } as const;

const commands: Record<string, (args: string[]) => Promise<void> | void> = {
  async assets(args) {
    const options = parse(args, { config: string, out: string, registry: string, 'registry-only': { type: 'boolean' } }, 0);
    const registryOnly = options.flag('registry-only');
    // Loaded here because Workbox takes most of a second, which the other commands don't need to wait for.
    const { buildInstance } = await import('./build.js');
    let warnings = 0;
    const result = await buildInstance({
      root: options.root,
      registryOnly,
      configFile: options.path('config'),
      outDir: options.path('out'),
      registryFile: options.path('registry'),
      info: say,
      warn: (message) => {
        warnings++;
        sayWarning(message);
      },
    });
    const ids = result.apps.map((a) => a.id).join(', ') || 'none';
    if (registryOnly) say(`registry written (apps: ${ids})`);
    else say(`${result.assetFileCount} asset files, ${result.precache.length} precached, apps: ${ids}${warnings ? `, ${warnings} warning(s)` : ''}`);
  },

  apps(args) {
    buildWorkspaces(parse(args, {}, 0).root, say);
  },

  async server(args) {
    const { root, positionals } = parse(args, {}, 2);
    const [entry, outfile] = positionals;
    checkVersions(root);
    if (entry === undefined && !existsSync(join(root, 'src/generated/registry.ts'))) throw new BuildError('src/generated/registry.ts not found; run housekey-build first');
    say(`server bundle written to ${relative(root, await bundleServer({ root, entry, outfile })).replaceAll('\\', '/')}`);
  },

  'check-size'(args) {
    const options = parse(args, { config: string }, 0);
    checkWorkerFirst(options.root, options.path('config'), sayWarning);
    if (options.text('config') === undefined && !existsSync(join(options.root, 'dist/assets'))) throw new BuildError('dist/assets not found; run housekey-build first');
    const { level, message } = checkBundleSize(options.root, options.path('config'));
    (level === 'warn' ? sayWarning : say)(message);
  },

  async 'check-modules'(args) {
    const { root, positionals } = parse(args, {}, Infinity);
    const ofInstance = positionals.length === 0;
    const entries = ofInstance ? instanceEntryFiles(root) : positionals;
    if (entries.length === 0) throw new BuildError(`${root} has no src/worker.ts or src/server.ts; name the module's entry file`);
    if (ofInstance) checkModuleCompatibility(root);
    const { errors, warnings } = await checkModules(root, entries, ofInstance);
    for (const message of warnings) sayWarning(message);
    if (errors.length > 0) throw new BuildError(errors.join('\n'));
    say('no Cloudflare or Node imports in the modules');
  },

  async seed(args) {
    const options = parse(args, { database: string, 'base-url': string, days: string, 'persist-to': string, config: string, out: string, force: { type: 'boolean' } }, 1);
    const days = Number(options.text('days') ?? 7);
    const database = options.path('database');
    const [file] = options.positionals;
    const { seedDatabase } = await import('./seed.js');
    const { links, roles } = seedDatabase(
      {
        root: options.root,
        file: file === undefined ? undefined : resolve(file),
        baseUrl: options.text('base-url'),
        days,
        database,
        persistTo: options.path('persist-to'),
        config: options.path('config'),
        force: options.flag('force'),
      },
      say,
    );
    const out = options.path('out');
    if (out) writeFileSync(out, JSON.stringify(links, null, 2));
    console.log(`\nSeeded ${links.length} people and ${roles} roles into ${database ?? 'the local D1 database'}.`);
    console.log(`Invite links (valid ${days} days, single use):\n`);
    for (const link of links) console.log(`  ${link.name.padEnd(12)} ${link.url}`);
    console.log(database ? '\nStart the Node server with this DATABASE_PATH and open a link to join.' : '\nStart the dev server with `npm run dev` and open a link to join.');
  },

  update(args) {
    const options = parse(args, { latest: { type: 'boolean' } }, 0);
    updateHousekey({ root: options.root, latest: options.flag('latest'), info: say, warn: sayWarning });
  },
};

const args = process.argv.slice(2);
const named = args[0] !== undefined && !args[0].startsWith('-');
try {
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    console.log(HELP);
  } else if (args[0] === '--version' || args[0] === '-v') {
    console.log(JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')).version);
  } else {
    const name = named ? args[0]! : 'assets';
    if (!Object.hasOwn(commands, name)) throw new BuildError(`unknown command "${name}" (see housekey-build --help)`);
    await commands[name]!(named ? args.slice(1) : args);
  }
} catch (err) {
  if (!(err instanceof BuildError)) throw err;
  console.error(`housekey build: error: ${err.message}`);
  process.exitCode = 1;
}
