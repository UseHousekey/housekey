import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import semver from 'semver';
import { BuildError } from './errors.js';
import { readManifest, workspaceFolders } from './workspaces.js';

const SIBLINGS = ['core', 'cloudflare', 'node', 'client', 'testing'].map((name) => `@housekey/${name}`);

export interface Installed {
  name: string;
  version: string;
  /** The package's folder. */
  folder: string;
  manifest: Record<string, unknown>;
}

/** The copy of a package that code in `from` gets, found the way Node looks for it. */
export function installed(name: string, from: string): Installed | null {
  for (const modules of createRequire(join(from, 'package.json')).resolve.paths(name) ?? []) {
    const file = join(modules, name, 'package.json');
    if (!existsSync(file)) continue;
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    return { name, version: String(manifest.version), folder: realpathSync(dirname(file)), manifest };
  }
  return null;
}

/** The instance's `package.json` and the folders that may have their own `node_modules`. */
function instanceFolders(root: string): { manifest: Record<string, unknown>; workspaces: string[] } {
  if (!existsSync(join(root, 'package.json'))) return { manifest: {}, workspaces: [] };
  return { manifest: readManifest(join(root, 'package.json')), workspaces: workspaceFolders(root) };
}

function dependencyNames(manifest: Record<string, unknown>): string[] {
  return ['dependencies', 'devDependencies', 'optionalDependencies'].flatMap((field) => Object.keys((manifest[field] as Record<string, string> | undefined) ?? {}));
}

/**
 * Housekey's packages are released together and depend on each other at one exact version. An
 * instance that updated only some of them would, for example, serve an admin section that doesn't
 * match the server's admin API, so the build stops. Workspaces are looked at too: one that lists
 * its own range for a Housekey package can keep an older copy after an update.
 */
export function checkVersions(root: string): void {
  const own = String(JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')).version);
  const { manifest, workspaces } = instanceFolders(root);
  const rootNames = dependencyNames(manifest).filter((name) => name.startsWith('@housekey/'));
  const different = new Map<string, Installed>();
  for (const from of [root, ...workspaces.map((folder) => join(root, folder))]) {
    for (const name of SIBLINGS) {
      const copy = installed(name, from);
      if (copy && copy.version !== own) different.set(copy.folder, copy);
    }
  }
  if (different.size === 0) return;
  const copies = [...different.values()].map((c) => `  ${c.name} ${c.version} in ${relative(root, c.folder).replaceAll('\\', '/')}`);
  const nested = [...different.values()].some((c) => !relative(root, c.folder).replaceAll('\\', '/').startsWith('node_modules/'));
  const names = rootNames.length > 0 ? rootNames : [...new Set([...different.values()].map((c) => c.name))];
  throw new BuildError(
    [
      `@housekey/build is ${own}, but these installed Housekey packages have another version:`,
      ...copies,
      `Every @housekey package must have the same version. Run in the instance's folder: npm install ${names.map((n) => `${n}@${own}`).join(' ')}`,
      ...(nested ? ['Workspaces should list @housekey packages as "*", so they use the ones in the root package.json.'] : []),
    ].join('\n'),
  );
}

/**
 * Modules from npm declare the core versions they were made for as a peer dependency. npm itself
 * only warns about a mismatch on `npm install` (and `npm ci` then fails), so the build checks it.
 */
export function checkModuleCompatibility(root: string): void {
  const core = installed('@housekey/core', root);
  if (!core) return;
  const { manifest: rootManifest, workspaces } = instanceFolders(root);
  const candidates: { name: string; version: string; range: unknown; folder: string }[] = [];
  const consider = (copy: Installed | null) => {
    if (!copy || copy.name.startsWith('@housekey/')) return;
    const range = (copy.manifest.peerDependencies as Record<string, unknown> | undefined)?.['@housekey/core'];
    if (range !== undefined) candidates.push({ name: copy.name, version: copy.version, range, folder: copy.folder });
  };
  for (const name of dependencyNames(rootManifest)) consider(installed(name, root));
  for (const folder of workspaces) {
    const manifest = readManifest(join(root, folder, 'package.json'));
    consider({ name: String(manifest.name ?? folder), version: String(manifest.version ?? ''), folder: join(root, folder), manifest });
    for (const name of dependencyNames(manifest)) consider(installed(name, join(root, folder)));
  }
  const unsupported = candidates.filter(({ range }) => typeof range !== 'string' || !semver.satisfies(core.version, range, { includePrerelease: true }));
  const seen = new Set<string>();
  const lines = unsupported.flatMap(({ name, version, range, folder }) => {
    if (seen.has(folder)) return [];
    seen.add(folder);
    return [`  ${name} ${version} supports @housekey/core ${String(range)}, but ${core.version} is installed: update it (npm install ${name}@latest) or remove it from src/worker.ts and src/server.ts`];
  });
  if (lines.length > 0) throw new BuildError(`modules made for another Housekey version:\n${lines.join('\n')}`);
}
