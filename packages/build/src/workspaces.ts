import { spawnSync } from 'node:child_process';
import { existsSync, globSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { BuildError } from './errors.js';
import { readText } from './files.js';

export function readManifest(file: string): Record<string, unknown> {
  if (!existsSync(file)) throw new BuildError(`${basename(file)} not found in ${dirname(file)}; run this in your instance's folder or pass --root`);
  let data: unknown;
  try {
    data = JSON.parse(readText(file));
  } catch (err) {
    throw new BuildError(`cannot read ${file}: ${(err as Error).message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BuildError(`${file} must be a JSON object`);
  return data as Record<string, unknown>;
}

/** The instance's npm workspaces, as folders relative to the root, in the order of the `workspaces` list in its `package.json`. */
export function workspaceFolders(root: string): string[] {
  const { workspaces = [] } = readManifest(join(root, 'package.json'));
  if (!Array.isArray(workspaces) || workspaces.some((w) => typeof w !== 'string')) {
    throw new BuildError(`${join(root, 'package.json')}: "workspaces" must be an array of folders`);
  }
  const folders = new Set<string>();
  for (const pattern of workspaces as string[]) {
    const negated = pattern.startsWith('!');
    const matches = globSync(negated ? pattern.slice(1) : pattern, { cwd: root, exclude: (name) => name === 'node_modules' })
      .map((folder) => folder.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, ''))
      .sort();
    for (const folder of matches) {
      if (negated) folders.delete(folder);
      else if (existsSync(join(root, folder, 'package.json'))) folders.add(folder);
    }
  }
  return [...folders];
}

/** The workspaces that have a `build` script. */
export function workspacesToBuild(root: string): string[] {
  return workspaceFolders(root).filter((folder) => {
    const { scripts } = readManifest(join(root, folder, 'package.json')) as { scripts?: { build?: unknown } };
    return typeof scripts?.build === 'string';
  });
}

/**
 * Runs the `build` script of every workspace that has one (such as a Vite app), so the Housekey
 * build finds their output. `npm run build --workspaces` can't be used: npm fails while a workspace
 * folder is still empty.
 */
export function buildWorkspaces(root: string, info: (message: string) => void = () => {}): void {
  // npm_execpath is set when this runs from an npm script; otherwise fall back to npm on PATH.
  const npm = /npm-cli\.[cm]?js$/.test(process.env.npm_execpath ?? '') ? process.env.npm_execpath : undefined;
  for (const workspace of workspacesToBuild(root)) {
    info(`building ${workspace}`);
    const options = { cwd: join(root, workspace), stdio: 'inherit' } as const;
    const result = npm ? spawnSync(process.execPath, [npm, 'run', 'build'], options) : spawnSync('npm run build', { ...options, shell: true });
    if (result.status !== 0) throw new BuildError(`building ${workspace} failed`);
  }
}
