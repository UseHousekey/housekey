import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import semver from 'semver';
import { BuildError, type Warn } from './errors.js';
import { runNpm } from './npm.js';
import { installed } from './versions.js';
import { readManifest, workspaceFolders } from './workspaces.js';

export const CHANGELOG_URL = 'https://github.com/UseHousekey/housekey/blob/main/CHANGELOG.md';

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];

/** The packages released together under one version; any other `@housekey/*` package, such as a module, has a version of its own. */
const FRAMEWORK = new Set(['@housekey/admin-ui', '@housekey/build', '@housekey/client', '@housekey/cloudflare', '@housekey/core', '@housekey/create', '@housekey/node', '@housekey/testing']);

export interface NpmResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface UpdateOptions {
  root: string;
  /** Take the newest release, also when it has breaking changes, instead of the newest one within the ranges in package.json. */
  latest?: boolean;
  info: (message: string) => void;
  warn: Warn;
  /** Runs npm in the instance's folder; with `show`, npm's output goes to the user. */
  npm?: (args: string[], show: boolean) => NpmResult;
  /** Runs the check-modules command of the Housekey build that is installed now; true when it passes. */
  checkModules?: () => boolean;
}

/** The `@housekey/*` packages the instance's root `package.json` lists, sorted. */
export function housekeyNames(manifest: Record<string, unknown>): string[] {
  const names = DEPENDENCY_FIELDS.flatMap((field) => Object.keys((manifest[field] as Record<string, string> | undefined) ?? {}));
  return [...new Set(names.filter((name) => name.startsWith('@housekey/')))].sort();
}

/**
 * Workspaces that name their own range for a Housekey package can keep an older copy after an
 * update, so they should take the version from the root with `"*"`.
 */
export function workspaceRanges(root: string): string[] {
  return workspaceFolders(root).flatMap((folder) => {
    const manifest = readManifest(join(root, folder, 'package.json'));
    return [...DEPENDENCY_FIELDS, 'peerDependencies'].flatMap((field) =>
      Object.entries((manifest[field] as Record<string, string> | undefined) ?? {})
        .filter(([name, range]) => name.startsWith('@housekey/') && range !== '*')
        .map(([name, range]) => `${folder}/package.json lists ${name} "${range}"; use "*" there, so the version comes from the root package.json`),
    );
  });
}

function defaultNpm(root: string) {
  return (args: string[], show: boolean): NpmResult => {
    const result = runNpm(args, { cwd: root, inherit: show });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
}

/** Runs the newly installed build's own check, because the code running this may be the version that was just replaced. */
function defaultCheckModules(root: string): () => boolean {
  return () => {
    let manifest: string;
    try {
      manifest = createRequire(join(root, 'package.json')).resolve('@housekey/build/package.json');
    } catch {
      return false;
    }
    const { bin } = JSON.parse(readFileSync(manifest, 'utf8')) as { bin: Record<string, string> };
    const script = join(dirname(manifest), bin['housekey-build']!);
    return spawnSync(process.execPath, [script, 'check-modules', '--root', root], { cwd: root, stdio: 'inherit' }).status === 0;
  };
}

/**
 * Updates every Housekey package of the instance together. npm ignores a wildcard such as
 * `npm update @housekey/*`, so the packages are named one by one, exactly those in the root
 * `package.json`. When npm fails or the modules no longer fit the new version, package.json and
 * the lock file are put back, which is why a lock file is required.
 */
export function updateHousekey(options: UpdateOptions): void {
  const { root, info, warn } = options;
  const npm = options.npm ?? defaultNpm(root);
  const checkModules = options.checkModules ?? defaultCheckModules(root);
  const manifestFile = join(root, 'package.json');
  const names = housekeyNames(readManifest(manifestFile));
  if (names.length === 0) throw new BuildError(`${manifestFile} lists no @housekey packages`);
  for (const message of workspaceRanges(root)) warn(message);

  const lockFile = join(root, 'package-lock.json');
  if (!existsSync(lockFile)) {
    throw new BuildError('update-housekey needs package-lock.json, so a failed update can be undone exactly. Run npm install, commit package-lock.json, then run this again.');
  }
  const main = names.includes('@housekey/core') ? '@housekey/core' : (names.find((name) => FRAMEWORK.has(name)) ?? names[0]!);
  const version = () => installed(main, root)?.version;
  const before = version();
  const saved = { manifest: readFileSync(manifestFile), lock: readFileSync(lockFile) };
  /** Puts package.json and the lock file back and reinstalls from them; returns what to tell the owner about node_modules. */
  const restore = (): string => {
    writeFileSync(manifestFile, saved.manifest);
    writeFileSync(lockFile, saved.lock);
    return npm(['install', '--no-audit', '--no-fund'], true).status === 0
      ? 'package.json and package-lock.json are as they were'
      : 'package.json and package-lock.json are restored, but node_modules is not; run npm ci';
  };

  const view = npm(['view', main, 'version', '--fetch-retries=1'], false);
  const newest = view.status === 0 ? semver.valid(view.stdout.trim()) : null;
  if (newest === null) {
    const reason = view.stderr.trim().split('\n').find((line) => line.includes('ERR')) ?? 'no answer';
    throw new BuildError(`cannot reach the npm registry (${reason}); nothing was changed`);
  }
  if (options.latest && before && semver.gte(before, newest)) {
    info(`Housekey is at ${before}, the newest version`);
    return;
  }

  // The framework gets an exact version, which npm saves as ^<version>; a range on the command line would need quoting for cmd.exe.
  // A module has a version line of its own, so it gets its newest release, and npm checks its peer range against the framework.
  const target = (name: string) => `${name}@${FRAMEWORK.has(name) ? newest : 'latest'}`;
  const args = options.latest ? ['install', '--no-audit', '--no-fund', ...names.map(target)] : ['update', '--no-audit', '--no-fund', ...names];
  const modules = names.filter((name) => !FRAMEWORK.has(name));
  info(`npm ${args.join(' ')}`);
  if (npm(args, true).status !== 0) {
    const hint = options.latest && modules.length > 0 ? `. If npm names a peer dependency, a module (${modules.join(', ')}) doesn't support Housekey ${newest} yet; see its changelog` : '';
    throw new BuildError(`npm could not update the Housekey packages (see above)${hint}; ${restore()}`);
  }
  if (!checkModules()) {
    const rejected = version() ?? 'the new version';
    throw new BuildError(`the update was undone, because a module doesn't fit Housekey ${rejected} (see above); ${restore()}`);
  }

  const after = version();
  if (before !== after) info(`Housekey updated from ${before} to ${after}; what changed: ${CHANGELOG_URL}`);
  if (after === newest) {
    if (before === after) info(`Housekey is at ${after}, the newest version`);
  } else if (after && semver.gt(newest, after)) {
    if (before === after) info(`Housekey is at ${after}`);
    if (semver.satisfies(newest, `^${after}`)) {
      info(`Housekey ${newest} is available; your package.json pins an older version. Run: npm run update-housekey -- --latest`);
    } else {
      info(`Housekey ${newest} is available. It has changes that can need work on your side: read "What you need to do" in ${CHANGELOG_URL}, then run: npm run update-housekey -- --latest`);
    }
  }
  if (before !== after) info('Build and test before you deploy: npm run build && npm test');
}
