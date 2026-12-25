import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { HousekeyAppEntry, HousekeyPageOptions } from '@housekey/core';
import { catalogs } from '@housekey/core/i18n';
import { STATIC_ASSET_HEADERS } from '@housekey/core/shared';
import { APP_ID_PATTERN, HOUSEKEY_MEMBER, pickAppleTouchIcon, resolveAppPath, validateAppManifest, type PageConfig } from './app-manifest.js';
import { BuildError, type Warn } from './errors.js';
import { assetFiles, checkFileSizes, folderVersion, listFiles, MAX_ASSET_FILES, publishableFiles, readText } from './files.js';
import { processHead, readHeadLinks } from './head.js';
import { PAGE_TEMPLATES, processPageTemplate, type TemplatePage } from './page-template.js';
import { checkModules, instanceEntryFiles } from './portability.js';
import { renderRegistry } from './registry.js';
import { themeCss } from './theme.js';
import { checkModuleCompatibility, checkVersions } from './versions.js';

const en = catalogs.en!;
const require = createRequire(import.meta.url);
/** The toolkit, boot, clearing, setup and offline scripts and the service worker, bundled when this package was built. */
const BROWSER_SCRIPTS = join(import.meta.dirname, '../dist/browser');
/** A service worker registration other than the framework's own `/sw.js`, which @housekey/client registers for notifications. */
const OTHER_WORKER = /serviceWorker\s*\.\s*register\s*\((?!\s*(['"`])\/sw\.js\1)/;

export interface BuildOptions {
  /** Instance root (where `housekey.apps.json` lives). */
  root: string;
  configFile?: string;
  outDir?: string;
  registryFile?: string;
  /** Only write the registry (enough for typecheck); skip assets and the service worker. */
  registryOnly?: boolean;
  warn?: Warn;
  /** Progress lines, such as which manifest each app was read from. */
  info?: (message: string) => void;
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
  if (!existsSync(configFile)) throw new BuildError(`${basename(configFile)} not found in ${dirname(resolve(configFile))}; run this in your instance's folder or pass --root`);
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

const MIGRATE_APP_JSON =
  'app.json is no longer supported; Housekey reads the standard web app manifest now. Move "name", "shortName" (as "short_name"), ' +
  '"themeColor" (as "theme_color"), "backgroundColor" (as "background_color") and the icons (as "icons": [{ "src": "icon-512.png" }, ' +
  '{ "src": "maskable-512.png", "purpose": "maskable" }]) to manifest.webmanifest, put "id", "permissions" and "description" in its ' +
  '"housekey" member, link it from index.html with <link rel="manifest" href="manifest.webmanifest">, link an Apple touch icon with ' +
  '<link rel="apple-touch-icon" href="..."> if you had one, and delete app.json (see https://github.com/UseHousekey/housekey/blob/main/docs/app-contract.md)';

const DEFAULT_MANIFEST_NAMES = ['manifest.webmanifest', 'manifest.json'];
const LINKED = 'linked from index.html';
const MANIFEST_MARKERS = ['name', 'short_name', 'icons', 'housekey'];

/**
 * Finds the app's web app manifest: the file the first `<link rel="manifest">` of `index.html`
 * points to, else `manifest.webmanifest`, else `manifest.json`. Returns its folder-relative path and
 * how it was found.
 */
function findManifest(links: string[], paths: ReadonlySet<string>, warn: Warn): { path: string; how: string } {
  if (links.length > 0) {
    const href = links[0]!;
    if (links.length > 1) warn(`index.html has ${links.length} <link rel="manifest"> elements; the first one is used`);
    const resolved = resolveAppPath(href, '', { allowQuery: true });
    if ('error' in resolved) throw new BuildError(`index.html: <link rel="manifest" href="${href}"> ${resolved.error}`);
    if (!paths.has(resolved.path)) {
      const migrate = paths.has('app.json') ? `; this folder still has app.json: ${MIGRATE_APP_JSON}` : '';
      throw new BuildError(`index.html links the manifest ${resolved.path}, which is not in the folder (paths are case-sensitive)${migrate}`);
    }
    return { path: resolved.path, how: LINKED };
  }
  const found = DEFAULT_MANIFEST_NAMES.find((name) => paths.has(name));
  if (found) return { path: found, how: 'no <link rel="manifest"> in index.html, default name' };
  if (paths.has('app.json')) throw new BuildError(MIGRATE_APP_JSON);
  throw new BuildError(
    'no web app manifest: add manifest.webmanifest with "name", "icons", "theme_color", "background_color" and a "housekey" member ' +
      'such as { "id": "my-app" }, and link it from index.html with <link rel="manifest" href="manifest.webmanifest"> (see https://github.com/UseHousekey/housekey/blob/main/docs/app-contract.md)',
  );
}

/** The join or welcome page options of an app: the manifest's `join` or `welcome` object and the folder's template. */
function pageOptions(page: TemplatePage, config: PageConfig | undefined, folder: string, files: ReadonlyMap<string, string>, id: string, warn: Warn): HousekeyPageOptions | undefined {
  const file = PAGE_TEMPLATES[page];
  const template = files.get(file);
  if (!config && !template) return undefined;
  const options: HousekeyPageOptions = {
    ...(config?.text !== undefined ? { text: config.text } : {}),
    ...(config?.image ? { image: config.image } : {}),
    ...(config?.showName === false ? { showName: false } : {}),
  };
  if (template) {
    try {
      options.template = processPageTemplate(readText(template), { page, id, files, warn });
    } catch (err) {
      throw err instanceof BuildError ? new BuildError(`${folder}: ${err.message}`) : err;
    }
    if (config?.image) warn(`"${HOUSEKEY_MEMBER}.${page}.image" is not shown, because ${file} replaces the page`);
    if (page === 'welcome' && config?.text !== undefined) warn(`"${HOUSEKEY_MEMBER}.welcome.text" is not shown, because welcome.html replaces the page`);
  }
  return options;
}

/**
 * Reads and validates one app folder. `info` receives one line per app naming the manifest the
 * build read.
 */
export function loadApp(folder: string, warn: Warn, info: (message: string) => void = () => {}): AppSource {
  const label = folder;
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new BuildError(`app folder ${folder} not found (if this app has its own build step, such as Vite, build it first)`);
  const prefix = (message: string) => `${label}: ${message}`;
  const { kept: files, skipped } = publishableFiles(listFiles(folder));
  if (skipped.length > 0) {
    warn(prefix(`skipped ${skipped.length} files in dot-folders or node_modules (e.g. ${skipped[0]!.rel})`));
  }
  checkFileSizes(files, label);
  const fileMap = new Map(files.map((f) => [f.rel, f.abs]));
  if (!fileMap.has('index.html')) throw new BuildError(prefix('index.html is missing'));
  const html = readText(join(folder, 'index.html'));
  const links = readHeadLinks(html);
  let config;
  let manifest;
  // Held back until the app id is known, so they carry the same prefix as the app's other warnings.
  const manifestWarnings: string[] = [];
  const holdWarning: Warn = (m) => manifestWarnings.push(m);
  try {
    manifest = findManifest(links.manifest, new Set(fileMap.keys()), holdWarning);
    let json: unknown;
    try {
      json = JSON.parse(readText(fileMap.get(manifest.path)!));
    } catch (err) {
      throw new BuildError(`cannot read ${manifest.path}: ${(err as Error).message}`);
    }
    if (manifest.how !== LINKED && json && typeof json === 'object' && !Array.isArray(json) && !MANIFEST_MARKERS.some((key) => key in json)) {
      throw new BuildError(
        `${manifest.path} does not look like a web app manifest (a build tool's asset manifest?); link yours with <link rel="manifest" href="…">`,
      );
    }
    config = validateAppManifest(json, manifest.path, fileMap, holdWarning);
  } catch (err) {
    for (const m of manifestWarnings) warn(prefix(m));
    throw err instanceof BuildError ? new BuildError(prefix(err.message)) : err;
  }
  const appWarn: Warn = (m) => warn(`${config.id}: ${m}`);
  for (const m of manifestWarnings) appWarn(m);
  if (fileMap.has('app.json')) appWarn(`app.json is no longer read and is published as a plain file; delete it (Housekey's fields are in ${manifest.path})`);
  info(`${config.id}: manifest ${manifest.path} (${manifest.how})`);
  const version = folderVersion(files);
  const appleTouchIcon = pickAppleTouchIcon(links.appleTouchIcons, fileMap, appWarn) ?? config.icon.src;
  let document: string;
  try {
    document = processHead(
      html,
      {
        id: config.id,
        version,
        title: config.shortName ?? config.name,
        themeColor: config.themeColor,
        appleTouchIcon,
        linksRead: true,
        ...(config.ownInstall ? { ownInstall: true } : {}),
      },
      appWarn,
    );
  } catch (err) {
    throw err instanceof BuildError ? new BuildError(`${config.id}: ${err.message}`) : err;
  }
  const assets = assetFiles(files);
  for (const file of assets) {
    if (/\.m?js$/.test(file.rel) && OTHER_WORKER.test(readFileSync(file.abs, 'utf8'))) {
      appWarn(`${file.rel} registers a service worker; apps must not, the framework owns /sw.js`);
    }
  }
  const joinOptions = pageOptions('join', config.join, folder, fileMap, config.id, appWarn);
  const welcomeOptions = pageOptions('welcome', config.welcome, folder, fileMap, config.id, appWarn);
  const entry: HousekeyAppEntry = {
    id: config.id,
    version,
    name: config.name,
    ...(config.shortName !== undefined ? { shortName: config.shortName } : {}),
    ...(config.description !== undefined ? { description: config.description } : {}),
    ...(config.manifestDescription !== undefined ? { manifestDescription: config.manifestDescription } : {}),
    themeColor: config.themeColor,
    backgroundColor: config.backgroundColor,
    icon: config.icon,
    ...(config.maskableIcon ? { maskableIcon: config.maskableIcon } : {}),
    permissions: config.permissions,
    document,
    ...(joinOptions ? { join: joinOptions } : {}),
    ...(welcomeOptions ? { welcome: welcomeOptions } : {}),
    ...(config.previewName ? { previewName: true } : {}),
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

/** Where the service worker expects its precache list, as Workbox's own build tool names it. */
const PRECACHE_PLACEHOLDER = 'self.__WB_MANIFEST';

const inside = (folder: string, path: string) => {
  const rel = relative(folder, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/**
 * The output folder is deleted and written anew, so it must not be a folder that holds anything
 * else: the instance, its sources or an app. An existing folder must look like an earlier build.
 */
export function assertSafeOutDir(outDir: string, keep: readonly string[]): void {
  const out = resolve(outDir);
  const [root] = keep;
  for (const path of [...keep, join(root!, 'package.json')]) {
    if (inside(out, resolve(path))) throw new BuildError(`the output folder ${outDir} contains ${path}, which the build would delete; choose another folder`);
  }
  if (existsSync(out) && readdirSync(out).length > 0 && !existsSync(join(out, '_hk'))) {
    throw new BuildError(`the output folder ${outDir} is not empty and doesn't look like an earlier build; choose an empty folder`);
  }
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
 * `index.html`, theme CSS, toolkit, boot script, offline page and the Workbox service worker). Stops
 * when a module the instance loads imports Cloudflare or Node APIs.
 */
export async function buildInstance(options: BuildOptions): Promise<BuildResult> {
  const warn = options.warn ?? ((m: string) => console.warn(`warning: ${m}`));
  const info = options.info ?? ((m: string) => console.log(m));
  const configFile = options.configFile ?? join(options.root, 'housekey.apps.json');
  const outDir = options.outDir ?? join(options.root, 'dist/assets');
  const registryFile = options.registryFile ?? join(options.root, 'src/generated/registry.ts');
  checkVersions(options.root);
  checkModuleCompatibility(options.root);

  const config = readAppsConfigFile(configFile);
  const sources = config.folders.map((folder) => loadApp(folder, warn, info));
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

  const entries = instanceEntryFiles(options.root);
  if (entries.length === 0) warn('modules were not checked: no src/worker.ts or src/server.ts');
  const modules = await checkModules(options.root, entries, true);
  for (const message of modules.warnings) warn(message);
  if (modules.errors.length > 0) throw new BuildError(modules.errors.join('\n'));
  assertSafeOutDir(outDir, [options.root, configFile, registryFile, ...config.folders]);

  const adminDir = dirname(require.resolve('@housekey/admin-ui/index.html'));
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  cpSync(dirname(require.resolve('@housekey/core/assets/_hk/hk.css')), join(outDir, '_hk'), { recursive: true });
  for (const script of ['client.js', 'boot.js', 'clear.js', 'offline.js', 'setup.js', 'signin.js']) cpSync(join(BROWSER_SCRIPTS, script), join(outDir, '_hk', script));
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

  const entriesToPrecache = listFiles(join(outDir, '_hk')).map((file) => ({
    url: `_hk/${file.rel}`,
    revision: createHash('sha256').update(readFileSync(file.abs)).digest('hex').slice(0, 32),
  }));
  const precache = entriesToPrecache.map((e) => e.url);
  assertNoAdminInPrecache(precache);
  const sw = readFileSync(join(BROWSER_SCRIPTS, 'sw.js'), 'utf8');
  if (sw.split(PRECACHE_PLACEHOLDER).length !== 2) throw new Error(`the bundled service worker must contain ${PRECACHE_PLACEHOLDER} once`);
  writeFileSync(join(outDir, 'sw.js'), sw.replace(PRECACHE_PLACEHOLDER, () => JSON.stringify(entriesToPrecache)));

  const assetFileCount = countFiles(outDir);
  if (assetFileCount > MAX_ASSET_FILES) throw new BuildError(`${assetFileCount} asset files; the limit is ${MAX_ASSET_FILES}`);
  return { apps, precache, assetFileCount };
}
