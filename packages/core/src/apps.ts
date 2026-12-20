import { escapeAttr } from './escape';

export const APP_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
export const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const VERSION_PATTERN = /^[0-9a-f]{8,64}$/;

/** Where the build leaves room for the per-request runtime tag in an app document. */
export const RUNTIME_PLACEHOLDER = '<!--hk:runtime-->';

export interface HousekeyAppIcon {
  /** Path relative to the app folder. */
  src: string;
  /** Pixel size, e.g. `512x512`. */
  sizes: string;
}

/** One app in the generated registry (`src/generated/registry.ts`, written by the build). */
export interface HousekeyAppEntry {
  id: string;
  /** Hash of the whole app folder. */
  version: string;
  name: string;
  shortName?: string;
  /** Shown in the admin section, for example when choosing between several apps. */
  description?: string;
  /** The standard manifest description, served in the per-app manifest. */
  manifestDescription?: string;
  themeColor: string;
  backgroundColor: string;
  icon: HousekeyAppIcon;
  maskableIcon?: HousekeyAppIcon;
  permissions: string[];
  /** The processed `index.html`, containing the runtime placeholder once. */
  document: string;
  /**
   * The app of everyone without an assignment to an app in this build. At most one entry may set
   * it; when the registry holds a single app, that app is the default without it.
   */
  default?: boolean;
}

export interface AppManifest {
  id: string;
  start_url: string;
  scope: string;
  display: 'standalone';
  name: string;
  short_name: string;
  description?: string;
  theme_color: string;
  background_color: string;
  icons: { src: string; sizes: string; type: string; purpose: 'any' | 'maskable' }[];
}

export function isAppId(value: string): boolean {
  return APP_ID_PATTERN.test(value);
}

/** URL of a file inside an app folder; the id must already be validated. */
export function appFileUrl(id: string, path: string): string {
  return `/apps/${id}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

interface LoadedApp {
  entry: HousekeyAppEntry;
  before: string;
  after: string;
  manifest: string;
}

/**
 * The apps known to this instance. Ids are validated here, once, so every URL built from an id
 * (base href, manifest link, theme CSS) only ever contains `[a-z0-9-]`.
 */
export class AppRegistry {
  readonly #apps = new Map<string, LoadedApp>();
  readonly #defaultId: string | null;

  constructor(entries: readonly HousekeyAppEntry[] = []) {
    for (const entry of entries) {
      if (!isAppId(entry.id)) throw new Error(`housekey: invalid app id ${JSON.stringify(entry.id)}`);
      if (this.#apps.has(entry.id)) throw new Error(`housekey: duplicate app id "${entry.id}"`);
      if (!VERSION_PATTERN.test(entry.version)) throw new Error(`housekey: app "${entry.id}" has an invalid version`);
      if (!COLOR_PATTERN.test(entry.themeColor) || !COLOR_PATTERN.test(entry.backgroundColor)) {
        throw new Error(`housekey: app "${entry.id}" has an invalid colour`);
      }
      const at = entry.document.indexOf(RUNTIME_PLACEHOLDER);
      if (at < 0) throw new Error(`housekey: app "${entry.id}" document has no runtime placeholder; rebuild it`);
      this.#apps.set(entry.id, {
        entry,
        before: entry.document.slice(0, at),
        after: entry.document.slice(at + RUNTIME_PLACEHOLDER.length),
        manifest: JSON.stringify(buildManifest(entry)),
      });
    }
    const marked = entries.filter((e) => e.default === true);
    if (marked.length > 1) throw new Error(`housekey: more than one default app (${marked.map((e) => e.id).join(', ')})`);
    this.#defaultId = marked[0]?.id ?? (entries.length === 1 ? entries[0]!.id : null);
  }

  /** The app of people without a usable assignment: the marked default, else the only app, else none. */
  defaultId(): string | null {
    return this.#defaultId;
  }

  /**
   * The app a person gets: the assigned one while it is in this build, else the default. An
   * assignment to an app that was removed from the build falls back too, so nobody is left without one.
   */
  resolve(assignedId: string | null | undefined): HousekeyAppEntry | null {
    return this.get(assignedId) ?? this.get(this.#defaultId);
  }

  get(id: string | null | undefined): HousekeyAppEntry | null {
    if (!id || !isAppId(id)) return null;
    return this.#apps.get(id)?.entry ?? null;
  }

  ids(): string[] {
    return [...this.#apps.keys()];
  }

  manifestJson(id: string): string | null {
    if (!isAppId(id)) return null;
    return this.#apps.get(id)?.manifest ?? null;
  }

  /** The app document with the runtime tag filled in. */
  render(id: string, runtime: { locale: string; viewAs: boolean }): string | null {
    const app = this.#apps.get(id);
    if (!app) return null;
    const meta = `<meta name="hk-runtime" data-locale="${escapeAttr(runtime.locale)}" data-view-as="${runtime.viewAs ? '1' : '0'}">`;
    return app.before + meta + app.after;
  }
}

export function buildManifest(entry: HousekeyAppEntry): AppManifest {
  const icons: AppManifest['icons'] = [
    { src: appFileUrl(entry.id, entry.icon.src), sizes: entry.icon.sizes, type: 'image/png', purpose: 'any' },
  ];
  if (entry.maskableIcon) {
    icons.push({ src: appFileUrl(entry.id, entry.maskableIcon.src), sizes: entry.maskableIcon.sizes, type: 'image/png', purpose: 'maskable' });
  }
  return {
    // Same id and start URL for every app, so a person moved to another app keeps the installed icon.
    id: '/',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    name: entry.name,
    short_name: entry.shortName ?? entry.name,
    ...(entry.manifestDescription ? { description: entry.manifestDescription } : {}),
    theme_color: entry.themeColor,
    background_color: entry.backgroundColor,
    icons,
  };
}
