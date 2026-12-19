import { readFileSync } from 'node:fs';
import { BuildError, type Warn } from './errors';
import { pngSize } from './png';

export const APP_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const PERMISSION_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const MAX_TEXT_LENGTH = 200;

export interface IconInfo {
  src: string;
  sizes: string;
}

/** A validated `app.json`, with icon paths checked against the folder. */
export interface AppConfig {
  id: string;
  name: string;
  shortName?: string;
  description?: string;
  icon: IconInfo;
  maskableIcon?: IconInfo;
  appleTouchIcon: string;
  themeColor: string;
  backgroundColor: string;
  permissions: string[];
}

const KEYS = new Set([
  'id',
  'name',
  'shortName',
  'description',
  'icon',
  'maskableIcon',
  'appleTouchIcon',
  'themeColor',
  'backgroundColor',
  'permissions',
]);

function isSafeRelativePath(path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('\\') || /^[a-zA-Z]:/.test(path) || path.includes('?') || path.includes('#')) return false;
  return !path.split('/').some((part) => part === '..' || part === '.' || part === '');
}

/**
 * Validates `app.json` strictly (unknown keys are errors) and checks the icons: PNG files inside the
 * folder, square and at least 512 px; the Apple touch icon must be 180 × 180. `files` maps the
 * folder's published relative paths to absolute paths; icon paths must match one exactly, so the
 * check is case-sensitive on every operating system.
 */
export function validateAppJson(value: unknown, files: ReadonlyMap<string, string>, warn: Warn): AppConfig {
  const errors: string[] = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BuildError('app.json must be a JSON object');
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (!KEYS.has(key)) errors.push(`unknown key "${key}"`);

  const text = (key: string, required: boolean): string | undefined => {
    const v = raw[key];
    if (v === undefined) {
      if (required) errors.push(`"${key}" is required`);
      return undefined;
    }
    if (typeof v !== 'string' || !v.trim()) errors.push(`"${key}" must be a non-empty string`);
    else if (v.length > MAX_TEXT_LENGTH) errors.push(`"${key}" is longer than ${MAX_TEXT_LENGTH} characters`);
    else return v;
    return undefined;
  };
  const color = (key: string): string => {
    const v = raw[key];
    if (typeof v !== 'string' || !COLOR_PATTERN.test(v)) errors.push(`"${key}" must be a colour like #2554d9`);
    return typeof v === 'string' ? v : '';
  };
  const png = (key: string, required: boolean, check: (w: number, h: number) => string | null): IconInfo | undefined => {
    const path = text(key, required);
    if (path === undefined) return undefined;
    if (!isSafeRelativePath(path)) {
      errors.push(`"${key}" must be a relative path inside the app folder`);
      return undefined;
    }
    const file = files.get(path);
    if (!file) {
      errors.push(`"${key}": file ${path} not found (paths are case-sensitive)`);
      return undefined;
    }
    const size = pngSize(readFileSync(file));
    if (!size) {
      errors.push(`"${key}": ${path} is not a PNG`);
      return undefined;
    }
    const problem = check(size.width, size.height);
    if (problem) {
      errors.push(`"${key}": ${path} ${problem}`);
      return undefined;
    }
    return { src: path, sizes: `${size.width}x${size.height}` };
  };
  const squareAtLeast512 = (w: number, h: number) => (w !== h ? `must be square (is ${w}x${h})` : w < 512 ? `must be at least 512 px (is ${w}x${h})` : null);

  const id = text('id', true);
  if (id !== undefined && !APP_ID_PATTERN.test(id)) errors.push(`"id" must match ${APP_ID_PATTERN.source}`);
  const name = text('name', true);
  const shortName = text('shortName', false);
  if (shortName !== undefined && shortName.length > 12) warn(`"shortName" is longer than 12 characters and may be cut off on home screens`);
  const description = text('description', false);
  const icon = png('icon', true, squareAtLeast512);
  const maskableIcon = png('maskableIcon', false, squareAtLeast512);
  const appleTouchIcon = png('appleTouchIcon', false, (w, h) => (w === 180 && h === 180 ? null : `must be 180x180 (is ${w}x${h})`));
  const themeColor = color('themeColor');
  const backgroundColor = color('backgroundColor');
  let permissions: string[] = [];
  if (raw.permissions !== undefined) {
    if (!Array.isArray(raw.permissions) || raw.permissions.some((p) => typeof p !== 'string' || !PERMISSION_PATTERN.test(p))) {
      errors.push(`"permissions" must be an array of permission strings matching ${PERMISSION_PATTERN.source}`);
    } else {
      permissions = [...new Set(raw.permissions as string[])];
    }
  }

  if (errors.length > 0 || !id || !name || !icon) throw new BuildError(`app.json: ${errors.join('; ')}`);
  return {
    id,
    name,
    ...(shortName !== undefined ? { shortName } : {}),
    ...(description !== undefined ? { description } : {}),
    icon,
    ...(maskableIcon ? { maskableIcon } : {}),
    appleTouchIcon: appleTouchIcon?.src ?? icon.src,
    themeColor,
    backgroundColor,
    permissions,
  };
}
