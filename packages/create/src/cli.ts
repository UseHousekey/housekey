import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs, USAGE } from './args.js';
import { archiveUrl, capital, download, fetchLatestVersion, NotFound, STARTER, type Source } from './download.js';
import { CreateError } from './errors.js';
import { checkTarget, cleanUp, packageNameFor, readTemplateFolder, setPackageName, writeEntries } from './folder.js';
import { readTarGz, stripTopFolder, subfolder, type Entry } from './tar.js';
import { cloneInstead, namedTemplate, TEMPLATES, type NamedTemplate, type Secret } from './templates.js';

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

interface Release {
  source: Source;
  tag: string;
  /** The message when the tag is missing and nobody can be asked. */
  missing: string;
  /** Asked when the tag is missing, before falling back to the main branch. */
  question: string;
  /** What to try instead, after "Nothing was created." */
  later: string;
  take(entries: Entry[]): Entry[];
}

async function fromGitHub(release: Release, yes: boolean, io: Io): Promise<Entry[]> {
  const { source, take } = release;
  try {
    return take(stripTopFolder(readTarGz(await download(archiveUrl({ tag: release.tag }, source), io.fetch, undefined, io.env, source))));
  } catch (error) {
    if (!(error instanceof NotFound)) throw error;
  }
  // The main branch belongs to another version than the one asked for, so only a person who says yes gets it.
  if (yes || !io.interactive) throw new CreateError(release.missing);
  const current = await yesNo(io, release.question, false);
  if (!current) throw new CreateError(`Nothing was created. ${release.later}`);
  try {
    return take(stripTopFolder(readTarGz(await download(archiveUrl({ branch: 'main' }, source), io.fetch, undefined, io.env, source))));
  } catch (error) {
    if (error instanceof NotFound) throw new CreateError(`${capital(source.label)} was not found on GitHub (github.com/${source.repository}). Try again later, ${source.instead}.`);
    throw error;
  }
}

async function namedEntries(template: NamedTemplate, target: string, yes: boolean, io: Io): Promise<Entry[]> {
  const instead = cloneInstead(template);
  const source: Source = { repository: template.repository, label: template.label, instead };
  const local = resolve(io.cwd, template.name);
  if (local !== target && existsSync(local)) io.log(`Using the named template ${template.name}. For your folder of that name, use --template ./${template.name} instead.`);
  io.log(`Looking up the latest ${template.package} on npm...`);
  const version = await fetchLatestVersion(template.package, io.fetch, io.env, instead);
  const what = `${capital(template.label)} ${version}`;
  io.log(`Downloading ${template.label} ${version} from GitHub...`);
  // The module is tagged in the same run that publishes it, so a published version without its tag is a mistake.
  return fromGitHub(
    {
      source,
      tag: `v${version}`,
      missing: `${what} is published on npm but not tagged on GitHub; please report it at github.com/${template.repository}/issues. Meanwhile, ${instead.replace(/^or /, '')}.`,
      question: `${what} is published on npm but not tagged on GitHub. Use the current template instead? It comes from the main branch of ${template.repository}, not from a release.`,
      later: `${capital(instead.replace(/^or /, ''))}.`,
      take: (entries) => subfolder(entries, template.folder, template.label),
    },
    yes,
    io,
  );
}

async function templateEntries(template: string | undefined, target: string, yes: boolean, io: Io): Promise<Entry[]> {
  if (template === undefined) {
    io.log(`Downloading the starter for Housekey ${VERSION} from GitHub...`);
    const later = 'Try again later, use an earlier version (npm create @housekey@<earlier version>), or use --template.';
    // The starter is tagged after the packages are published, so the newest tag can be missing for a while.
    return fromGitHub(
      {
        source: STARTER,
        tag: `v${VERSION}`,
        missing: `The starter for Housekey ${VERSION} is not on GitHub yet; it usually follows a release within a day. ${later}`,
        question: `The starter for Housekey ${VERSION} is not out yet. Use the current starter instead? It installs an earlier Housekey; \`npm run update-housekey\` moves it up later.`,
        later,
        take: (entries) => entries,
      },
      yes,
      io,
    );
  }
  const named = namedTemplate(template);
  if (named) return namedEntries(named, target, yes, io);
  const path = resolve(io.cwd, template);
  const stats = statSync(path, { throwIfNoEntry: false });
  if (!stats) throw new CreateError(`The template ${template} does not exist. Named templates: ${TEMPLATES.map((t) => t.name).join(', ')}.`);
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

const quote = (path: string) => (/[\s'"&|<>^()]/.test(path) ? `"${path}"` : path);

/**
 * The secrets the new instance's `.dev.vars.example` lists, with a description from `TEMPLATES` where one exists.
 * `SETUP_CODE` is left out: Housekey generates one when it is empty.
 */
export function secretsToSet(entries: Entry[]): Secret[] {
  const example = entries.find((entry) => entry.path === '.dev.vars.example' && entry.type === 'file');
  if (!example) return [];
  const described = new Map(TEMPLATES.flatMap((template) => template.secrets).map((secret) => [secret.name, secret.what]));
  const names = [...example.data.toString('utf8').matchAll(/^[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*=/gm)].map((match) => match[1]!);
  return [...new Set(names)].filter((name) => name !== 'SETUP_CODE').map((name) => ({ name, what: described.get(name) ?? 'README.md says what it is' }));
}

function nextSteps(folder: string, installed: boolean, io: Io, secrets: Secret[]): void {
  const rel = relative(io.cwd, folder);
  const width = Math.max(0, ...secrets.map((secret) => secret.name.length)) + 2;
  const some = secrets.length > 0;
  const lines = [
    '',
    rel ? `Your Housekey is in ${quote(rel)}. Next steps:` : 'Your Housekey is in this folder. Next steps:',
    '',
    ...(rel ? [`  cd ${quote(rel)}`] : []),
    ...(installed ? [] : ['  npm install']),
    ...(some ? ['  copy .dev.vars.example to .dev.vars and fill in the secrets below'] : []),
    '  npm run dev            try it on http://localhost:8787 (the setup code is printed there)',
    ...(some ? ['', 'Secrets to set (README.md says how to get each one):', ...secrets.map((secret) => `  ${secret.name.padEnd(width)}${secret.what}`)] : []),
    '',
    'On Cloudflare (free plan): `npx wrangler login`, then `npm run deploy`' + (some ? ', then set each secret above with' : '. README.md explains how to'),
    ...(some ? ['`npx wrangler secret put <name>`. README.md explains how to connect a GitHub or GitLab repository instead.'] : ['connect a GitHub or GitLab repository instead.']),
    '',
    'With Docker: copy compose.example.yaml to compose.yaml, put HOUSEKEY_DOMAIN=<your domain> in a file',
    ...(some
      ? ["named .env, with each secret above as NAME='value' (in single quotes), and run `docker compose up -d --build`", '(the image needs the package-lock.json from npm install).']
      : ['named .env and run `docker compose up -d --build` (the image needs the package-lock.json from npm install).']),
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
    io.error(`Put -- before the options: npm create @housekey@latest ${quote(options.folder ?? 'my-housekey')} -- --template ${io.env.npm_config_template === 'true' ? '<name or path>' : quote(io.env.npm_config_template)}`);
    return 2;
  }

  let folderName = options.folder;
  if (folderName === undefined && io.interactive && !options.yes) folderName = (await io.ask('Folder for your Housekey: (my-housekey) ')).trim() || 'my-housekey';
  if (folderName === undefined) {
    io.error(`Give the folder to create.\n\n${USAGE}`);
    return 2;
  }
  const folder = resolve(io.cwd, folderName);
  let secrets: Secret[];
  try {
    checkTarget(folder);
    const entries = await templateEntries(options.template, folder, options.yes, io);
    for (const file of ['package.json', 'wrangler.jsonc']) {
      if (!entries.some((entry) => entry.path === file && entry.type === 'file')) throw new CreateError(`That is not a Housekey starter or template: it has no ${file} at the top.`);
    }
    secrets = secretsToSet(entries);
    const { exists: existed } = checkTarget(folder);
    try {
      mkdirSync(folder, { recursive: true });
      writeEntries(folder, entries);
      setPackageName(folder, packageNameFor(folder));
    } catch (error) {
      cleanUp(folder, existed);
      throw error instanceof CreateError ? error : new CreateError(`Could not write the files into ${folder} (${(error as Error).message}). Nothing was kept.`);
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
  nextSteps(folder, installed, io, secrets);
  return failed ? 1 : 0;
}
