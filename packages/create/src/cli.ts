import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs, USAGE } from './args.js';
import { archiveUrl, download, NotFound } from './download.js';
import { CreateError } from './errors.js';
import { checkTarget, cleanUp, packageNameFor, readTemplateFolder, setPackageName, writeEntries } from './folder.js';
import { readTarGz, stripTopFolder, type Entry } from './tar.js';

export const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export interface Io {
  fetch: typeof fetch;
  /** Whether questions can be asked; without a terminal the defaults of `--yes` don't apply. */
  interactive: boolean;
  ask(question: string): Promise<string>;
  log(line: string): void;
  error(line: string): void;
  /** Runs a command in `cwd` with its output shown; `npm` stands for npm itself. */
  run(command: 'npm' | 'git', args: string[], cwd: string): SpawnSyncReturns<Buffer>;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** npm's own script, so npm runs without a shell on Windows, where `npm` is a .cmd file. */
function npmScript(): string | undefined {
  const fromNpm = process.env.npm_execpath;
  if (fromNpm && /npm-cli\.[cm]?js$/.test(fromNpm)) return fromNpm;
  const besideNode = join(dirname(process.execPath), process.platform === 'win32' ? '' : '../lib', 'node_modules/npm/bin/npm-cli.js');
  return existsSync(besideNode) ? besideNode : undefined;
}

export function runCommand(command: 'npm' | 'git', args: string[], cwd: string): SpawnSyncReturns<Buffer> {
  const options = { cwd, stdio: 'inherit' } as const;
  if (command === 'git') return spawnSync('git', args, options);
  const script = npmScript();
  return script ? spawnSync(process.execPath, [script, ...args], options) : spawnSync('npm', args, { ...options, shell: process.platform === 'win32' });
}

async function yesNo(io: Io, question: string, fallback: boolean): Promise<boolean> {
  const answer = (await io.ask(`${question} ${fallback ? '(Y/n)' : '(y/N)'} `)).trim().toLowerCase();
  return answer === '' ? fallback : answer === 'y' || answer === 'yes';
}

const NOT_FOUND = 'The starter was not found on GitHub (github.com/UseHousekey/housekey-starter). Try again later, or use --template with a copy of it.';

async function starterEntries(template: string | undefined, yes: boolean, io: Io): Promise<Entry[]> {
  if (template !== undefined) {
    const path = resolve(io.cwd, template);
    const stats = statSync(path, { throwIfNoEntry: false });
    if (!stats) throw new CreateError(`The template ${template} does not exist.`);
    if (stats.isFile()) {
      let archive: Buffer;
      try {
        archive = readFileSync(path);
      } catch (error) {
        throw new CreateError(`Could not read the template ${template} (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}).`);
      }
      return stripTopFolder(readTarGz(archive));
    }
    const entries = readTemplateFolder(path);
    io.log(`Copied ${entries.length} files from ${template} (files git ignores, and local secrets, were left out).`);
    return entries;
  }
  io.log(`Downloading the starter for Housekey ${VERSION} from GitHub...`);
  try {
    return stripTopFolder(readTarGz(await download(archiveUrl({ tag: `v${VERSION}` }), io.fetch, undefined, io.env)));
  } catch (error) {
    if (!(error instanceof NotFound)) throw error;
  }
  // The starter is tagged after the packages are published, so the newest tag can be missing for a
  // while. Its main branch is for another version, so only a person who says yes gets it.
  const later = `Try again later, use an earlier version (npm create @housekey@<earlier version>), or use --template.`;
  if (yes || !io.interactive) throw new CreateError(`The starter for Housekey ${VERSION} is not on GitHub yet; it usually follows a release within a day. ${later}`);
  const current = await yesNo(io, `The starter for Housekey ${VERSION} is not out yet. Use the current starter instead? It installs an earlier Housekey; \`npm run update-housekey\` moves it up later.`, false);
  if (!current) throw new CreateError(`Nothing was created. ${later}`);
  try {
    return stripTopFolder(readTarGz(await download(archiveUrl({ branch: 'main' }), io.fetch, undefined, io.env)));
  } catch (error) {
    if (error instanceof NotFound) throw new CreateError(NOT_FOUND);
    throw error;
  }
}

const quote = (path: string) => (/[\s'"&|<>^()]/.test(path) ? `"${path}"` : path);

function nextSteps(folder: string, installed: boolean, io: Io): void {
  const rel = relative(io.cwd, folder);
  const lines = [
    '',
    rel ? `Your Housekey is in ${quote(rel)}. Next steps:` : 'Your Housekey is in this folder. Next steps:',
    '',
    ...(rel ? [`  cd ${quote(rel)}`] : []),
    ...(installed ? [] : ['  npm install']),
    '  npm run dev            try it on http://localhost:8787 (the setup code is printed there)',
    '',
    'On Cloudflare (free plan): `npx wrangler login`, then `npm run deploy`. README.md explains how to',
    'connect a GitHub or GitLab repository instead.',
    '',
    'With Docker: copy compose.example.yaml to compose.yaml, put HOUSEKEY_DOMAIN=<your domain> in a file',
    'named .env and run `docker compose up -d --build` (the image needs the package-lock.json from npm install).',
    '',
    'README.md has the details, including the setup right after the first start.',
  ];
  for (const line of lines) io.log(line);
}

/** The whole command; returns the exit code. */
export async function main(argv: string[], io: Io): Promise<number> {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    io.error(`${(error as Error).message}. Run with --help for the options.`);
    return 2;
  }
  if (options.help) {
    io.log(USAGE);
    return 0;
  }
  if (options.version) {
    io.log(VERSION);
    return 0;
  }
  // Without `--`, npm takes `--template x` as its own setting and passes on only the folder.
  if (options.template === undefined && io.env.npm_config_template) {
    io.error('Put -- before the options: npm create @housekey@latest my-housekey -- --template <path>');
    return 2;
  }

  let folderName = options.folder;
  if (folderName === undefined && io.interactive && !options.yes) folderName = (await io.ask('Folder for your Housekey: (my-housekey) ')).trim() || 'my-housekey';
  if (folderName === undefined) {
    io.error(`Give the folder to create.\n\n${USAGE}`);
    return 2;
  }
  const folder = resolve(io.cwd, folderName);
  try {
    checkTarget(folder);
    const entries = await starterEntries(options.template, options.yes, io);
    for (const file of ['package.json', 'wrangler.jsonc']) {
      if (!entries.some((entry) => entry.path === file && entry.type === 'file')) throw new CreateError(`That is not a Housekey starter: it has no ${file} at the top.`);
    }
    const { exists: existed } = checkTarget(folder);
    try {
      mkdirSync(folder, { recursive: true });
      writeEntries(folder, entries);
      setPackageName(folder, packageNameFor(folder));
    } catch (error) {
      cleanUp(folder, existed);
      throw error instanceof CreateError ? error : new CreateError(`Could not write the starter into ${folder} (${(error as Error).message}). Nothing was kept.`);
    }
  } catch (error) {
    if (!(error instanceof CreateError)) throw error;
    io.error(error.message);
    return 1;
  }
  io.log(`Created ${folder}`);

  const decide = async (given: boolean | undefined, question: string) => given ?? (options.yes ? true : io.interactive ? await yesNo(io, question, true) : false);
  let failed = false;
  let installed = false;
  if (await decide(options.install, 'Install the dependencies now with npm install?')) {
    const result = io.run('npm', ['install'], folder);
    installed = result.status === 0;
    if (!installed) {
      failed = true;
      io.error(result.error ? `Could not start npm (${result.error.message}).` : 'npm install failed; see the messages above. Fix the cause and run npm install in the new folder.');
    }
  }
  if (await decide(options.git, 'Start a git repository here with git init?')) {
    // symbolic-ref instead of `git init --initial-branch`, which git before 2.28 doesn't know.
    const init = io.run('git', ['init', '--quiet'], folder);
    const branch = init.status === 0 ? io.run('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], folder) : init;
    if (branch.status === 0) io.log('Started a git repository (branch main).');
    else {
      failed = true;
      io.error(init.error ? 'git was not found. Install git and run git init in the new folder.' : 'git init failed; see the messages above.');
    }
  }
  nextSteps(folder, installed, io);
  return failed ? 1 : 0;
}
