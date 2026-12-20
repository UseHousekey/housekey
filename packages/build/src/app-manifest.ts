import { readFileSync } from 'node:fs';
import { BuildError, type Warn } from './errors';
import { pngSize } from './png';

export const APP_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
const COLOR_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const PERMISSION_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const MAX_TEXT_LENGTH = 200;
const MIN_ICON_SIZE = 512;
const MIN_APPLE_TOUCH_ICON_SIZE = 180;

/** The member of the app's Web App Manifest that holds Housekey's own fields. */
export const HOUSEKEY_MEMBER = 'housekey';
const HOUSEKEY_KEYS = new Set(['id', 'permissions', 'description']);

export interface IconInfo {
  src: string;
  sizes: string;
}

/** An app's settings, read from its Web App Manifest, with icon paths checked against the folder. */
export interface AppConfig {
  id: string;
  name: string;
  shortName?: string;
  /** Shown in the admin section: `housekey.description`, else the standard `description`. */
  description?: string;
  /** The standard `description` member, served in the per-app manifest. */
  manifestDescription?: string;
  icon: IconInfo;
  maskableIcon?: IconInfo;
  themeColor: string;
  backgroundColor: string;
  permissions: string[];
}

export type ResolvedPath = { path: string } | { error: string };

/**
 * Resolves a URL reference from a manifest or `index.html` to a path inside the app folder.
 * `baseDir` is the folder-relative directory the reference is relative to ('' for the folder root).
 * A root-absolute reference (`/icon.png`) counts from the folder root, because the folder is
 * served as its own root (`/apps/<id>/`). Percent-escapes are decoded; `..` may not leave the folder.
 */
export function resolveAppPath(ref: string, baseDir: string, options: { allowQuery?: boolean } = {}): ResolvedPath {
  let value = ref.trim();
  if (!value) return { error: 'is empty' };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) || value.startsWith('//')) return { error: 'must be a path inside the app folder, not a URL' };
  if (value.includes('\\')) return { error: 'must use forward slashes' };
  const cut = value.search(/[?#]/);
  if (cut >= 0) {
    if (!options.allowQuery) return { error: 'must not have a query or fragment' };
    value = value.slice(0, cut);
  }
  const parts: string[] = [];
  if (!value.startsWith('/') && baseDir) parts.push(...baseDir.split('/'));
  const segments = value.replace(/^\//, '').split('/');
  for (const [i, raw] of segments.entries()) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return { error: 'has an invalid percent-escape' };
    }
    if (segment.includes('/') || segment.includes('\\')) return { error: 'has an encoded slash' };
    if (segment === '' || segment === '.') {
      if (i === segments.length - 1) return { error: 'must name a file' };
      continue;
    }
    if (segment === '..') {
      if (parts.length === 0) return { error: 'must stay inside the app folder' };
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return { path: parts.join('/') };
}

type ImageCheck = { width: number; height: number } | { problem: string };

function readPngSize(path: string, files: ReadonlyMap<string, string>): ImageCheck | null {
  const file = files.get(path);
  if (!file) return null;
  const notPng = { problem: `${path} is not a PNG (home screens on iPhone need PNG icons)` };
  // The served manifest and Apple link declare image/png, and assets are served by extension.
  if (!/\.png$/i.test(path)) return notPng;
  return pngSize(readFileSync(file)) ?? notPng;
}

function dirOf(path: string): string {
  const at = path.lastIndexOf('/');
  return at < 0 ? '' : path.slice(0, at);
}

interface IconCandidate {
  path: string;
  purposes: Set<string>;
  size?: number;
  problem?: string;
  kind?: 'small' | 'not-square' | 'not-png';
}

/**
 * Validates an app's Web App Manifest. Standard members are read leniently: `name` (or
 * `short_name`), `short_name`, `description`, `icons`, `theme_color` and `background_color`;
 * everything else, such as `id`, `start_url`, `scope` and `display`, is ignored, because the
 * framework serves its own manifest. Housekey's own fields live in the `"housekey"` member, which
 * is strict: unknown keys are errors.
 *
 * Icons: the largest square PNG of at least 512 px with purpose `any` (or no purpose) becomes the
 * icon, the largest with purpose `maskable` the maskable icon. The PNG header decides the size, not
 * `sizes`. `src` is resolved against the manifest's own location and must match a published file
 * exactly, so the check is case-sensitive on every operating system. `files` maps the folder's
 * published relative paths to absolute paths; `manifestPath` is the manifest's path in the folder.
 */
export function validateAppManifest(value: unknown, manifestPath: string, files: ReadonlyMap<string, string>, warn: Warn): AppConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BuildError(`${manifestPath} must be a JSON object`);
  const errors: string[] = [];
  const raw = value as Record<string, unknown>;

  const text = (record: Record<string, unknown>, key: string, label: string): string | undefined => {
    const v = record[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || !v.trim()) errors.push(`"${label}" must be a non-empty string`);
    else if (v.length > MAX_TEXT_LENGTH) errors.push(`"${label}" is longer than ${MAX_TEXT_LENGTH} characters`);
    else return v;
    return undefined;
  };
  const color = (key: string): string => {
    const v = raw[key];
    if (v === undefined) {
      errors.push(`"${key}" is required (a colour like #2554d9)`);
      return '';
    }
    if (typeof v !== 'string' || !COLOR_PATTERN.test(v.trim())) {
      errors.push(`"${key}" must be a colour like #2554d9 or #fff (other CSS colour forms are not supported), not ${JSON.stringify(v)}`);
      return '';
    }
    const hex = v.trim().slice(1).toLowerCase();
    return `#${hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex}`;
  };

  const member = raw[HOUSEKEY_MEMBER];
  let hk: Record<string, unknown> = {};
  if (member === undefined) {
    errors.push(`"${HOUSEKEY_MEMBER}" member is missing; add Housekey's fields, for example "${HOUSEKEY_MEMBER}": { "id": "my-app" }`);
  } else if (!member || typeof member !== 'object' || Array.isArray(member)) {
    errors.push(`"${HOUSEKEY_MEMBER}" must be an object`);
  } else {
    hk = member as Record<string, unknown>;
    for (const key of Object.keys(hk)) {
      if (!HOUSEKEY_KEYS.has(key)) {
        errors.push(`unknown key "${HOUSEKEY_MEMBER}.${key}" (allowed: id, permissions, description; name, icons and colours are standard members outside "${HOUSEKEY_MEMBER}")`);
      }
    }
    if (hk.id === undefined) errors.push(`"${HOUSEKEY_MEMBER}.id" is required`);
  }
  const id = text(hk, 'id', `${HOUSEKEY_MEMBER}.id`);
  if (id !== undefined && !APP_ID_PATTERN.test(id)) errors.push(`"${HOUSEKEY_MEMBER}.id" must be 2 to 32 lowercase letters, digits or dashes, starting with a letter (for example "my-app")`);
  let permissions: string[] = [];
  if (hk.permissions !== undefined) {
    const list: unknown[] = Array.isArray(hk.permissions) ? hk.permissions : [];
    const bad = list.findIndex((p) => typeof p !== 'string' || !PERMISSION_PATTERN.test(p));
    if (!Array.isArray(hk.permissions)) {
      errors.push(`"${HOUSEKEY_MEMBER}.permissions" must be an array of permission strings matching ${PERMISSION_PATTERN.source}`);
    } else if (bad >= 0) {
      errors.push(`"${HOUSEKEY_MEMBER}.permissions" must be an array of permission strings matching ${PERMISSION_PATTERN.source}; ${JSON.stringify(list[bad])} is not one`);
    } else {
      permissions = [...new Set(hk.permissions as string[])];
    }
  }
  let manifestDescription: string | undefined;
  const standardDescription = raw.description;
  if (standardDescription !== undefined) {
    // Borrowed from the standard and optional, so a bad value is dropped rather than failing the build.
    if (typeof standardDescription === 'string' && standardDescription.trim() && standardDescription.length <= MAX_TEXT_LENGTH) {
      manifestDescription = standardDescription;
    } else {
      warn(`"description" is not a non-empty text of at most ${MAX_TEXT_LENGTH} characters; it is ignored`);
    }
  }
  const description = text(hk, 'description', `${HOUSEKEY_MEMBER}.description`) ?? manifestDescription;

  const shortName = text(raw, 'short_name', 'short_name');
  if (shortName !== undefined && shortName.length > 12) warn(`"short_name" is longer than 12 characters and may be cut off on home screens`);
  const name = text(raw, 'name', 'name') ?? shortName;
  if (raw.name === undefined && raw.short_name === undefined) errors.push(`"name" is required`);
  const themeColor = color('theme_color');
  const backgroundColor = color('background_color');

  const icons = pickIcons(raw.icons, manifestPath, files, errors, warn);

  if (errors.length > 0 || !id || !name || !icons.icon) throw new BuildError(`${manifestPath}: ${errors.join('; ')}`);
  return {
    id,
    name,
    ...(shortName !== undefined ? { shortName } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(manifestDescription !== undefined ? { manifestDescription } : {}),
    icon: icons.icon,
    ...(icons.maskable ? { maskableIcon: icons.maskable } : {}),
    themeColor,
    backgroundColor,
    permissions,
  };
}

function pickIcons(
  value: unknown,
  manifestPath: string,
  files: ReadonlyMap<string, string>,
  errors: string[],
  warn: Warn,
): { icon?: IconInfo; maskable?: IconInfo } {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(`"icons" must list at least one square PNG of ${MIN_ICON_SIZE} px or more`);
    return {};
  }
  const baseDir = dirOf(manifestPath);
  const errorsBefore = errors.length;
  const candidates: IconCandidate[] = [];
  for (const [index, entry] of value.entries()) {
    const label = `icons[${index}]`;
    const { src, purpose } = (entry && typeof entry === 'object' ? entry : {}) as { src?: unknown; purpose?: unknown };
    if (typeof src !== 'string' || (purpose !== undefined && typeof purpose !== 'string')) {
      warn(`"${label}" is not a valid icon entry; it is ignored`);
      continue;
    }
    const purposes = new Set(purpose === undefined || !purpose.trim() ? ['any'] : purpose.trim().toLowerCase().split(/\s+/));
    if (!purposes.has('any') && !purposes.has('maskable')) continue;
    const resolved = resolveAppPath(src, baseDir);
    if ('error' in resolved) {
      errors.push(`"${label}.src" ${resolved.error}`);
      continue;
    }
    const check = readPngSize(resolved.path, files);
    if (!check) {
      errors.push(`"${label}": file ${resolved.path} not found (paths are case-sensitive and relative to the manifest)`);
      continue;
    }
    const candidate: IconCandidate = { path: resolved.path, purposes };
    if ('problem' in check) Object.assign(candidate, { problem: check.problem, kind: 'not-png' });
    else if (check.width !== check.height) Object.assign(candidate, { problem: `${resolved.path} must be square (is ${check.width}x${check.height})`, kind: 'not-square' });
    else if (check.width < MIN_ICON_SIZE) Object.assign(candidate, { problem: `${resolved.path} must be at least ${MIN_ICON_SIZE} px (is ${check.width}x${check.height})`, kind: 'small' });
    else candidate.size = check.width;
    candidates.push(candidate);
  }

  const pick = (purpose: string): { icon?: IconInfo; unusable: IconCandidate[] } => {
    const withPurpose = candidates.filter((c) => c.purposes.has(purpose));
    let best: IconCandidate | undefined;
    for (const c of withPurpose) if (c.size !== undefined && (!best || c.size > best.size!)) best = c;
    const unusable = withPurpose.filter((c) => c.problem !== undefined);
    return { ...(best ? { icon: { src: best.path, sizes: `${best.size}x${best.size}` } } : {}), unusable };
  };
  const warned = new Set<string>();
  const warnOnce = (message: string) => {
    if (warned.has(message)) return;
    warned.add(message);
    warn(message);
  };
  // Smaller and non-PNG icons (favicons, SVGs) sit next to a large PNG in stock templates, so only a
  // non-square PNG, which is more likely a mistake, warns when a usable icon exists.
  const warnsNextToUsable = (c: IconCandidate) => c.kind === 'not-square';

  const any = pick('any');
  if (!any.icon) {
    if (errors.length === errorsBefore) {
      const reasons = [...new Set(any.unusable.map((c) => c.problem!))];
      errors.push(reasons.length > 0 ? `no usable icon: ${reasons.join('; ')}` : `"icons" needs an icon with purpose "any" (or no purpose)`);
    }
  } else {
    for (const c of any.unusable) if (warnsNextToUsable(c)) warnOnce(`icon ${c.problem}; it is not used`);
  }
  const maskable = pick('maskable');
  if (!maskable.icon && maskable.unusable.length > 0) {
    warnOnce(`no usable maskable icon (${[...new Set(maskable.unusable.map((c) => c.problem!))].join('; ')}); the served manifest has none`);
  } else {
    for (const c of maskable.unusable) if (warnsNextToUsable(c)) warnOnce(`icon ${c.problem}; it is not used`);
  }
  return { ...(any.icon ? { icon: any.icon } : {}), ...(maskable.icon ? { maskable: maskable.icon } : {}) };
}

/**
 * Picks the Apple touch icon from the `<link rel="apple-touch-icon">` hrefs of `index.html`: the
 * smallest square PNG of at least 180 px (iOS shows 180 × 180). Unusable links only warn, because
 * the framework falls back to the app icon.
 */
export function pickAppleTouchIcon(hrefs: readonly string[], files: ReadonlyMap<string, string>, warn: Warn): string | undefined {
  let best: { path: string; size: number } | undefined;
  for (const href of hrefs) {
    const resolved = resolveAppPath(href, '', { allowQuery: true });
    if ('error' in resolved) {
      warn(`<link rel="apple-touch-icon" href="${href}"> ${resolved.error}; it is not used`);
      continue;
    }
    const check = readPngSize(resolved.path, files);
    let problem: string;
    if (!check) problem = `file ${resolved.path} not found (paths are case-sensitive)`;
    else if ('problem' in check) problem = check.problem;
    else if (check.width !== check.height) problem = `${resolved.path} must be square (is ${check.width}x${check.height})`;
    else if (check.width < MIN_APPLE_TOUCH_ICON_SIZE) problem = `${resolved.path} must be at least ${MIN_APPLE_TOUCH_ICON_SIZE} px (is ${check.width}x${check.height})`;
    else {
      if (!best || check.width < best.size) best = { path: resolved.path, size: check.width };
      continue;
    }
    warn(`<link rel="apple-touch-icon" href="${href}">: ${problem}; it is not used`);
  }
  return best?.path;
}
