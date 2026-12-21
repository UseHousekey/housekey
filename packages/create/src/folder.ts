import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { CreateError } from './errors.js';
import { LIMITS, nameProblem, safePath, type Entry, type Limits } from './tar.js';

/**
 * Checks that the new instance can go into `folder`: a usable name, and a folder that doesn't exist
 * yet or is empty. Returns whether it already exists, so a failed run only removes what it created.
 * `path` is the platform's path module; tests pass `path.win32`.
 */
export function checkTarget(folder: string, path: typeof nodePath = nodePath): { exists: boolean } {
  const name = path.basename(path.resolve(folder));
  if (name === '') throw new CreateError(`${folder} is the top of a drive. Choose a new folder name.`);
  const problem = nameProblem(name);
  if (problem) throw new CreateError(`${folder} can't be the folder's name: ${problem}. Choose another name.`);
  let stats;
  try {
    stats = lstatSync(folder);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { exists: false };
    throw new CreateError(`Can't use ${folder} (${code ?? (error as Error).message}).`);
  }
  if (!stats.isDirectory()) throw new CreateError(`${folder} already exists and is not a folder. Choose another name.`);
  if (readdirSync(folder).length > 0) throw new CreateError(`${folder} is not empty. Choose a new folder name; nothing is ever written into a folder that has files.`);
  return { exists: true };
}

/** An npm package name made from the folder's name: lower case, other characters as `-`. */
export function packageNameFor(folder: string): string {
  const name = nodePath
    .basename(nodePath.resolve(folder))
    .toLowerCase()
    .replace(/[^a-z0-9._~-]+/g, '-')
    .replace(/^[._-]+/, '')
    .replace(/-+$/, '')
    .slice(0, 214);
  return name === '' || name === 'node_modules' || name === 'favicon.ico' ? 'housekey' : name;
}

/** Sets `name` in the instance's `package.json`, keeping its layout. */
export function setPackageName(folder: string, name: string): void {
  const file = nodePath.join(folder, 'package.json');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new CreateError('The new folder has no package.json.');
  }
  const manifest = JSON.parse(text) as Record<string, unknown>;
  const indent = /^[ \t]+/m.exec(text)?.[0] ?? '  ';
  writeFileSync(file, `${JSON.stringify({ ...manifest, name }, null, indent)}\n`);
}

/** Writes checked entries below `folder`; a resolved path outside it is refused even so. */
export function writeEntries(folder: string, entries: Entry[]): void {
  const root = nodePath.resolve(folder);
  for (const entry of entries) {
    const target = nodePath.resolve(root, ...safePath(entry.path));
    const rel = nodePath.relative(root, target);
    if (rel === '' || rel === '..' || rel.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(rel)) {
      throw new CreateError(`The template contains an unsafe path (${JSON.stringify(entry.path)}). Nothing was written.`);
    }
    if (entry.type === 'directory') mkdirSync(target, { recursive: true });
    else {
      mkdirSync(nodePath.dirname(target), { recursive: true });
      writeFileSync(target, entry.data, { flag: 'wx' });
    }
  }
}

/**
 * What a template folder leaves out when git can't say what it ignores: the starter's `.gitignore`,
 * plus test output. The install test checks that every line of the starter's `.gitignore` is here.
 */
export const TEMPLATE_IGNORES = [
  '.git/',
  'node_modules/',
  'dist/',
  '.wrangler/',
  '.data/',
  '*.db',
  '*.db-wal',
  '*.db-shm',
  '.dev.vars',
  '.dev.vars.*',
  '!.dev.vars.example',
  '.env',
  '.env.*',
  '!.env.example',
  'coverage/',
  '.vs/',
  '.vscode/',
  '.idea/',
  '*.log',
  '.DS_Store',
  'Thumbs.db',
  'src/generated/',
  'test-results/',
  'playwright-report/',
];

/** Local secrets, never copied from a template even when git tracks them. */
const SECRETS = ['.npmrc', '.dev.vars', '.dev.vars.*', '!.dev.vars.example', '.env', '.env.*', '!.env.example'];

/** The subset of .gitignore syntax the lists above use: `name`, `dir/`, `a/b/`, `*.ext`, `name.*` and `!name`. */
function ignoredBy(patterns: string[], path: string, isDirectory: boolean): boolean {
  const parts = path.split('/');
  const name = parts[parts.length - 1]!;
  const matches = (pattern: string) => {
    const directoryOnly = pattern.endsWith('/');
    const body = directoryOnly ? pattern.slice(0, -1) : pattern;
    if (directoryOnly && !isDirectory) return false;
    if (body.includes('/')) return path === body;
    if (body.startsWith('*')) return name.endsWith(body.slice(1));
    if (body.endsWith('*')) return name.startsWith(body.slice(0, -1));
    return name === body;
  };
  let ignored = false;
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      if (ignored && matches(pattern.slice(1))) ignored = false;
    } else if (matches(pattern)) ignored = true;
  }
  return ignored;
}

/** The files git would take from `folder` (tracked and untracked, not ignored), or `undefined` outside a git checkout. */
function gitFiles(folder: string): string[] | undefined {
  // A template may be someone else's checkout: its own fsmonitor setting must not run.
  const git = (...args: string[]) => spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', folder, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const inside = git('rev-parse', '--is-inside-work-tree');
  if (inside.error || inside.status !== 0 || inside.stdout.trim() !== 'true') return undefined;
  const listed = git('ls-files', '-z', '--cached', '--others', '--exclude-standard');
  if (listed.status !== 0) return undefined;
  return [...new Set(listed.stdout.split('\0').filter(Boolean))].filter((file) => existsSync(nodePath.join(folder, file))).sort();
}

/**
 * The files of a starter folder given with `--template`, as entries. In a git checkout these are the
 * files git would commit; elsewhere everything except `TEMPLATE_IGNORES`. Local secrets (`.npmrc`,
 * `.dev.vars`, `.env`) are always left out. Links are refused like in an archive.
 */
export function readTemplateFolder(folder: string, limits: Limits = LIMITS): Entry[] {
  const root = nodePath.resolve(folder);
  const fromGit = gitFiles(root);
  const files: string[] = [];
  if (fromGit) files.push(...fromGit);
  else {
    const walk = (dir: string) => {
      for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = nodePath.relative(root, nodePath.join(dir, item.name)).split(nodePath.sep).join('/');
        if (ignoredBy(TEMPLATE_IGNORES, rel, item.isDirectory())) continue;
        if (item.isDirectory()) walk(nodePath.join(dir, item.name));
        else files.push(rel);
      }
    };
    walk(root);
  }
  const entries: Entry[] = [];
  let total = 0;
  for (const rel of files) {
    const parts = rel.split('/');
    if (parts.some((part) => /^(?:\.git|node_modules)$/i.test(part))) continue;
    if (ignoredBy(SECRETS, rel, false)) continue;
    safePath(rel);
    if (entries.length + 1 > limits.maxEntries) throw new CreateError(`The template has more than ${limits.maxEntries} files, more than a Housekey instance should.`);
    const path = nodePath.join(root, ...parts);
    let data: Buffer;
    try {
      const stats = lstatSync(path);
      if (stats.isSymbolicLink()) throw new CreateError(`The template contains a link (${rel}), which this tool does not copy.`);
      if (!stats.isFile()) throw new CreateError(`The template contains ${rel}, which is neither a file nor a folder.`);
      data = readFileSync(path);
    } catch (error) {
      if (error instanceof CreateError) throw error;
      throw new CreateError(`Could not read ${rel} from the template (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}).`);
    }
    total += data.length;
    if (total > limits.maxTotalBytes) throw new CreateError(`The template is larger than ${limits.maxTotalBytes / 1024 / 1024} MiB, more than a Housekey instance should be.`);
    entries.push({ path: rel, type: 'file', data });
  }
  return entries;
}

/** Undoes a failed run: removes the folder if this run created it, otherwise only what it put inside. */
export function cleanUp(folder: string, existed: boolean): void {
  if (!existed) return rmSync(folder, { recursive: true, force: true });
  for (const name of readdirSync(folder)) rmSync(nodePath.join(folder, name), { recursive: true, force: true });
}
