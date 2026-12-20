import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BuildError } from './errors.js';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_ASSET_FILES = 20_000;

export interface FolderFile {
  /** Path relative to the folder, with `/` separators. */
  rel: string;
  abs: string;
  size: number;
}

/** Every file under a folder, sorted by path. */
export function listFiles(folder: string): FolderFile[] {
  const out: FolderFile[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) out.push({ rel, abs, size: statSync(abs).size });
    }
  };
  walk(folder, '');
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/** Fails on any file over 25 MiB (the Cloudflare asset limit). */
export function checkFileSizes(files: FolderFile[], label: string): void {
  for (const file of files) {
    if (file.size > MAX_FILE_BYTES) throw new BuildError(`${label}: ${file.rel} is larger than 25 MiB`);
  }
}

/** Files at the root of an app folder that the framework serves itself, never as static files. */
const SERVED_BY_FRAMEWORK = new Set(['index.html', 'join.html', 'welcome.html']);

/**
 * The files of an app folder that become static assets: everything except the root `index.html`,
 * `join.html` and `welcome.html` (served by the Worker) and `*.br`/`*.gz` files that have an
 * uncompressed sibling (Cloudflare compresses assets itself; Blazor publishes both).
 */
export function assetFiles(files: FolderFile[]): FolderFile[] {
  const paths = new Set(files.map((f) => f.rel));
  return files.filter((f) => {
    if (SERVED_BY_FRAMEWORK.has(f.rel)) return false;
    const compressed = /^(.*)\.(br|gz)$/.exec(f.rel);
    return !(compressed && paths.has(compressed[1]!));
  });
}

/** Version of an app: a hash over the paths and contents of every file in its folder. */
export function folderVersion(files: FolderFile[]): string {
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(`${file.rel}\0${file.size}\0`);
    hash.update(readFileSync(file.abs));
  }
  return hash.digest('hex').slice(0, 16);
}

function isPublishable(rel: string): boolean {
  return rel.split('/').every((part) => part === '.well-known' || (!part.startsWith('.') && part !== 'node_modules'));
}

/**
 * Drops files in dot-folders (or dotfiles) other than `.well-known`, and anything in
 * `node_modules`: a folder pointed at a source tree must not publish `.env` or `.git`.
 */
export function publishableFiles(files: FolderFile[]): { kept: FolderFile[]; skipped: FolderFile[] } {
  const kept: FolderFile[] = [];
  const skipped: FolderFile[] = [];
  for (const file of files) (isPublishable(file.rel) ? kept : skipped).push(file);
  return { kept, skipped };
}

/** Reads a UTF-8 text file without a leading byte order mark (Windows editors often add one). */
export function readText(file: string): string {
  const text = readFileSync(file, 'utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
