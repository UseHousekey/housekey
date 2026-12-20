import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { WORKER_FIRST_PATHS } from '@housekey/core/internal';
import { BuildError, type Warn } from './errors.js';
import { readText } from './files.js';
import { parseJsonc } from './jsonc.js';

const CONFIG_FILES = ['wrangler.json', 'wrangler.jsonc', 'wrangler.toml'];

/**
 * Cloudflare serves a static file before running the Worker unless its path is in
 * `assets.run_worker_first`. A Housekey version that needs a new path there would otherwise fail
 * quietly after an update (the admin section, for example, is only served after a permission check),
 * so the Cloudflare build stops until the owner's configuration lists every path.
 */
export function checkWorkerFirst(root: string, configFile?: string, warn: Warn = () => {}): void {
  const file = configFile ?? CONFIG_FILES.map((name) => join(root, name)).find((path) => existsSync(path));
  if (file === undefined) throw new BuildError(`no wrangler.jsonc found in ${root}; run this in your instance's folder or pass --config`);
  if (!existsSync(file)) throw new BuildError(`${file} not found`);
  const name = basename(file);
  if (name.endsWith('.toml')) {
    warn(`${name}: cannot check assets.run_worker_first in a TOML file; it must contain ${WORKER_FIRST_PATHS.join(', ')}`);
    return;
  }
  let config: { assets?: { run_worker_first?: unknown } };
  try {
    config = parseJsonc(readText(file)) as typeof config;
  } catch (err) {
    throw new BuildError(`cannot read ${file}: ${(err as Error).message}`);
  }
  const listed = config?.assets?.run_worker_first;
  if (listed === true) return;
  const entries = Array.isArray(listed) ? listed.filter((entry): entry is string => typeof entry === 'string') : [];
  const excluded = entries.filter((entry) => entry.startsWith('!')).filter((entry) => WORKER_FIRST_PATHS.some((path) => overlaps(entry.slice(1), path)));
  if (excluded.length > 0) {
    throw new BuildError(`${name}: "assets.run_worker_first" excludes ${excluded.map((e) => `"${e}"`).join(', ')}, which would let Cloudflare serve Housekey's paths as plain files and skip its checks. Remove ${excluded.length === 1 ? 'it' : 'them'}.`);
  }
  const included = entries.filter((entry) => !entry.startsWith('!'));
  const missing = WORKER_FIRST_PATHS.filter((path) => !included.some((entry) => covers(entry, path)));
  if (missing.length === 0) return;
  throw new BuildError(
    [
      `${name}: "assets.run_worker_first" must list every path Housekey handles itself, but ${missing.map((p) => `"${p}"`).join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing.`,
      `This Housekey version needs: "run_worker_first": ${JSON.stringify(WORKER_FIRST_PATHS)}`,
      'Without them Cloudflare would serve those paths as plain files and skip Housekey\'s checks. Copy the list into the "assets" section and build again.',
    ].join('\n'),
  );
}

const prefix = (pattern: string) => (pattern.endsWith('*') ? pattern.slice(0, -1) : pattern);

/** Whether a listed pattern sends every request of a required path to the Worker. */
function covers(entry: string, path: string): boolean {
  return entry === path || (entry.endsWith('*') && prefix(path).startsWith(prefix(entry)));
}

/** Whether an excluded pattern matches any request of a required path. */
function overlaps(excluded: string, path: string): boolean {
  if (covers(excluded, path)) return true;
  return path.endsWith('*') && prefix(excluded).startsWith(prefix(path));
}
