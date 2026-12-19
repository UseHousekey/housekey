import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HousekeyAppEntry } from '@housekey/core';
import { catalogs } from '@housekey/core/i18n';
import { STATIC_ASSET_HEADERS } from '@housekey/core/shared';
import { build as esbuild } from 'esbuild';
import { getManifest, injectManifest } from 'workbox-build';
import { APP_ID_PATTERN, validateAppJson } from './app-json';
import { BuildError, type Warn } from './errors';
import { assetFiles, checkFileSizes, folderVersion, listFiles, MAX_ASSET_FILES, publishableFiles, readText } from './files';
import { processHead } from './head';
import { renderRegistry } from './registry';
import { themeCss } from './theme';

const en = catalogs.en!;
const PACKAGES = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export interface BuildOptions {
  /** Instance root (where `housekey.apps.json` lives). */
  root: string;
  configFile?: string;
  outDir?: string;
  registryFile?: string;
  /** Only write the registry (enough for typecheck); skip assets and the service worker. */
  registryOnly?: boolean;
  /** The built admin section (Vite output of `@housekey/admin-ui`), copied to `/admin/`. */
  adminDir?: string;
  warn?: Warn;
}

export interface BuildResult {
  apps: HousekeyAppEntry[];
  /** URLs precached by the service worker, relative to the asset root. */
  precache: string[];
  assetFileCount: number;
}

interface AppSource {
  folder: string;
  entry: HousekeyAppEntry;
  assets: ReturnType<typeof assetFiles>;
}

export interface AppsConfig {
  /** App folders, resolved against the config file's folder. */
  folders: string[];
  /** Id of the app for people without an assignment; null leaves it to the single-app rule. */
  defaultApp: string | null;
}

/** Reads the app folders from `housekey.apps.json`. */
export function readAppsConfig(configFile: string): string[] {
  return readAppsConfigFile(configFile).folders;
}

/**
 * Reads `housekey.apps.json`: `{ "apps": ["path/to/app-folder", ...], "defaultApp"?: "<app id>" }`,
 * paths relative to the file.
 */
export function readAppsConfigFile(configFile: string): AppsConfig {
  let data: unknown;
  try {
    data = JSON.parse(readText(configFile));
  } catch (err) {
    throw new BuildError(`cannot read ${configFile}: ${(err as Error).message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BuildError(`${configFile} must be a JSON object`);
  const unknown = Object.keys(data).filter((k) => k !== 'apps' && k !== 'defaultApp');
  if (unknown.length > 0) throw new BuildError(`${configFile}: unknown key "${unknown[0]}"`);
  const defaultApp = (data as { defaultApp?: unknown }).defaultApp ?? null;
  if (defaultApp !== null && (typeof defaultApp !== 'string' || !APP_ID_PATTERN.test(defaultApp))) {
    throw new BuildError(`${configFile}: "defaultApp" must be an app id`);
  }
  const apps = (data as { apps?: unknown }).apps;
  if (!Array.isArray(apps) || apps.some((a) => typeof a !== 'string' || !a)) {
    throw new BuildError(`${configFile}: "apps" must be an array of folder paths`);
  }
  for (const app of apps as string[]) {
    if (isAbsolute(app) || /^[A-Za-z]:/.test(app) || app.includes('\\')) {
      throw new BuildError(`${configFile}: "${app}": use a relative path with forward slashes`);
    }
  }
  return { folders: apps.map((a: string) => resolve(dirname(configFile), a)), defaultApp: defaultApp as string | null };
}

export function loadApp(folder: string, warn: Warn): AppSource {
  const label = folder;
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new BuildError(`app folder ${folder} not found (if this app has its own build step, such as Vite, build it first)`);
  const prefix = (message: string) => `${label}: ${message}`;
  let json: unknown;
  try {
    json = JSON.parse(readText(join(folder, 'app.json')));
  } catch (err) {
    throw new BuildError(prefix(`cannot read app.json: ${(err as Error).message}`));
  }
  const { kept: files, skipped } = publishableFiles(listFiles(folder));
  if (skipped.length > 0) {
    warn(prefix(`skipped ${skipped.length} files in dot-folders or node_modules (e.g. ${skipped[0]!.rel})`));
  }
  let config;
  try {
    config = validateAppJson(json, new Map(files.map((f) => [f.rel, f.abs])), (m) => warn(prefix(m)));
  } catch (err) {
    throw err instanceof BuildError ? new BuildError(prefix(err.message)) : err;
  }
  const appWarn: Warn = (m) => warn(`${config.id}: ${m}`);
  if (!files.some((f) => f.rel === 'index.html')) throw new BuildError(prefix('index.html is missing'));
  checkFileSizes(files, config.id);
  const version = folderVersion(files);
  let document: string;
  try {
    document = processHead(
      readText(join(folder, 'index.html')),
      {
        id: config.id,
        version,
        title: config.shortName ?? config.name,
        themeColor: config.themeColor,
        appleTouchIcon: config.appleTouchIcon,
      },
      appWarn,
    );
  } catch (err) {
    throw err instanceof BuildError ? new BuildError(`${config.id}: ${err.message}`) : err;
  }
  const assets = assetFiles(files);
  for (const file of assets) {
    if (/\.m?js$/.test(file.rel) && /serviceWorker\s*\.\s*register/.test(readFileSync(file.abs, 'utf8'))) {
      appWarn(`${file.rel} registers a service worker; apps must not, the framework owns /sw.js`);
    }
  }
  const entry: HousekeyAppEntry = {
    id: config.id,
    version,
    name: config.name,
    ...(config.shortName !== undefined ? { shortName: config.shortName } : {}),
    ...(config.description !== undefined ? { description: config.description } : {}),
    themeColor: config.themeColor,
    backgroundColor: config.backgroundColor,
    icon: config.icon,
    ...(config.maskableIcon ? { maskableIcon: config.maskableIcon } : {}),
    permissions: config.permissions,
    document,
  };
  return { folder, entry, assets };
}

function writeIfChanged(file: string, content: string): void {
  if (existsSync(file) && readFileSync(file, 'utf8') === content) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** Cloudflare's `_headers` file: applies to static asset responses, not to responses the Worker builds itself. */
export function staticHeadersFile(): string {
  const lines = Object.entries(STATIC_ASSET_HEADERS).map(([name, value]) => `  ${name}: ${value}`);
  return `/*\n${lines.join('\n')}\n`;
}

function offlineHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${en['offline.title']}</title>
<link rel="icon" href="/_hk/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/_hk/hk.css">
<script src="/_hk/offline.js" defer></script>
</head>
<body>
<main class="hk-card">
<h1 data-i18n="offline.heading">${en['offline.heading']}</h1>
<p data-i18n="offline.body">${en['offline.body']}</p>
<button id="hk-retry" type="button" class="hk-button" data-i18n="offline.retry">${en['offline.retry']}</button>
</main>
</body>
</html>
`;
}

async function bundleBrowserScripts(outDir: string, swSrc: string): Promise<void> {
  const common = { bundle: true, minify: true, target: 'es2022', platform: 'browser', legalComments: 'none', logLevel: 'silent' } as const;
  await Promise.all([
    esbuild({ ...common, entryPoints: [join(PACKAGES, 'client/src/index.ts')], format: 'esm', outfile: join(outDir, '_hk/client.js') }),
    esbuild({ ...common, entryPoints: [join(PACKAGES, 'client/src/boot.ts')], format: 'iife', outfile: join(outDir, '_hk/boot.js') }),
    esbuild({ ...common, entryPoints: [join(PACKAGES, 'build/runtime/offline.ts')], format: 'iife', outfile: join(outDir, '_hk/offline.js') }),
    esbuild({ ...common, entryPoints: [join(PACKAGES, 'admin-ui/src/setup.ts')], format: 'iife', outfile: join(outDir, '_hk/setup.js') }),
    esbuild({
      ...common,
      entryPoints: [join(PACKAGES, 'build/runtime/sw.ts')],
      format: 'iife',
      outfile: swSrc,
      define: { 'process.env.NODE_ENV': '"production"' },
    }),
  ]);
}

/** Throws if the precache list contains anything under `admin/` (the admin bundle is only served after a server-side check). */
export function assertNoAdminInPrecache(urls: string[]): void {
  const leaked = urls.filter((u) => u.replace(/^\//, '').startsWith('admin/'));
  if (leaked.length > 0) throw new BuildError(`service worker precache must not contain admin files: ${leaked.join(', ')}`);
}

function countFiles(dir: string): number {
  return listFiles(dir).length;
}

/**
 * Builds an instance: validates and processes every app listed in `housekey.apps.json`, writes the
 * generated registry and assembles the static asset directory (framework files, app folders minus
 * `index.html`, theme CSS, toolkit, boot script, offline page and the Workbox service worker).
 */
export async function buildInstance(options: BuildOptions): Promise<BuildResult> {
  const warn = options.warn ?? ((m: string) => console.warn(`warning: ${m}`));
  const configFile = options.configFile ?? join(options.root, 'housekey.apps.json');
  const outDir = options.outDir ?? join(options.root, 'dist/assets');
  const registryFile = options.registryFile ?? join(options.root, 'src/generated/registry.ts');

  const config = readAppsConfigFile(configFile);
  const sources = config.folders.map((folder) => loadApp(folder, warn));
  const seen = new Map<string, string>();
  for (const source of sources) {
    const other = seen.get(source.entry.id);
    if (other) throw new BuildError(`app id "${source.entry.id}" is used by both ${other} and ${source.folder}`);
    seen.set(source.entry.id, source.folder);
  }
  const apps = sources.map((s) => s.entry);
  if (config.defaultApp !== null) {
    const entry = apps.find((a) => a.id === config.defaultApp);
    if (!entry) throw new BuildError(`${configFile}: "defaultApp" "${config.defaultApp}" is not one of the listed apps`);
    entry.default = true;
  }
  writeIfChanged(registryFile, renderRegistry(apps));
  if (options.registryOnly) return { apps, precache: [], assetFileCount: 0 };

  const adminDir = options.adminDir ?? join(PACKAGES, 'admin-ui/dist');
  if (!existsSync(join(adminDir, 'index.html'))) {
    throw new BuildError(`the admin section is not built (${adminDir}); run npm run build -w @housekey/admin-ui first`);
  }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  cpSync(join(PACKAGES, 'core/assets'), outDir, { recursive: true });
  cpSync(adminDir, join(outDir, 'admin'), { recursive: true });
  for (const { entry, assets } of sources) {
    for (const file of assets) {
      const target = join(outDir, 'apps', entry.id, ...file.rel.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      cpSync(file.abs, target);
    }
    writeIfChanged(join(outDir, '_hk/theme', `${entry.id}.css`), themeCss(entry));
  }
  writeFileSync(join(outDir, '_hk/offline.html'), offlineHtml());
  writeFileSync(join(outDir, '_headers'), staticHeadersFile());

  const tmp = mkdtempSync(join(tmpdir(), 'housekey-sw-'));
  try {
    const swSrc = join(tmp, 'sw.js');
    await bundleBrowserScripts(outDir, swSrc);
    const swConfig = {
      globDirectory: outDir,
      globPatterns: ['_hk/**/*'],
      globIgnores: ['admin/**'],
    };
    const { manifestEntries } = await getManifest(swConfig);
    const precache = (manifestEntries ?? []).map((e) => e.url);
    assertNoAdminInPrecache(precache);
    await injectManifest({ ...swConfig, swSrc, swDest: join(outDir, 'sw.js') });

    const assetFileCount = countFiles(outDir);
    if (assetFileCount > MAX_ASSET_FILES) throw new BuildError(`${assetFileCount} asset files; the limit is ${MAX_ASSET_FILES}`);
    return { apps, precache, assetFileCount };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
