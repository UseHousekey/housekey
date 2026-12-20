import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { ConfigError } from './config.js';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

/** Cloudflare's default for static files: browsers may keep a copy but must check it on every use. */
const CACHE_CONTROL = 'public, max-age=0, must-revalidate';

/** Files in the asset root that configure Cloudflare and are never served there either. */
const CONFIG_FILES = new Set(['_headers', '_redirects', '_routes.json', '.assetsignore']);

export interface HeaderRule {
  pattern: RegExp;
  set: [name: string, value: string][];
  detach: string[];
}

function patternToRegExp(pattern: string): RegExp {
  let source = '';
  for (const part of pattern.split(/(\*|:[A-Za-z]\w*)/)) {
    if (part === '*') source += '.*';
    else if (part.startsWith(':') && part.length > 1) source += '[^/]+';
    else source += part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

/**
 * Parses a Cloudflare `_headers` file: an unindented path pattern (`*` matches anything, `:name`
 * one segment) followed by indented `Name: value` lines, or `! Name` to remove a header set by an
 * earlier rule. Rules for absolute URLs are not supported and throw.
 */
export function parseHeadersFile(text: string): HeaderRule[] {
  const rules: HeaderRule[] = [];
  let current: HeaderRule | null = null;
  text.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) return;
    const where = `_headers line ${index + 1}`;
    if (!/^\s/.test(line)) {
      if (!trimmed.startsWith('/')) throw new Error(`${where}: only path patterns starting with "/" are supported`);
      current = { pattern: patternToRegExp(trimmed), set: [], detach: [] };
      rules.push(current);
      return;
    }
    if (!current) throw new Error(`${where}: header without a path pattern above it`);
    if (trimmed.startsWith('!')) {
      current.detach.push(trimmed.slice(1).trim());
      return;
    }
    const colon = trimmed.indexOf(':');
    if (colon <= 0) throw new Error(`${where}: expected "Name: value"`);
    current.set.push([trimmed.slice(0, colon).trim(), trimmed.slice(colon + 1).trim()]);
  });
  return rules;
}

function applyRules(headers: Headers, rules: readonly HeaderRule[], pathname: string): void {
  const matching = rules.filter((rule) => rule.pattern.test(pathname));
  const added = new Set<string>();
  for (const rule of matching) {
    for (const [name, value] of rule.set) {
      const key = name.toLowerCase();
      // As on Cloudflare: the file overrides the defaults, and several matching rules combine their values.
      if (added.has(key)) headers.append(name, value);
      else headers.set(name, value);
      added.add(key);
    }
  }
  for (const rule of matching) for (const name of rule.detach) headers.delete(name);
}

/**
 * The URL path as segments inside the asset root, or null when it could leave the root or name
 * something that is never served: `.` and `..` (also percent-encoded), encoded slashes and
 * backslashes, NUL, drive or stream separators, hidden files and names Windows would alias.
 */
function safeSegments(pathname: string): string[] | null {
  if (!pathname.startsWith('/')) return null;
  const segments: string[] = [];
  for (const raw of pathname.slice(1).split('/')) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (segment === '' || segment === '.' || segment === '..') return null;
    if (/[/\\\0:]/.test(segment) || /[. ]$/.test(segment)) return null;
    if (segment.startsWith('.') && segment !== '.well-known') return null;
    segments.push(segment);
  }
  return segments.length > 0 ? segments : null;
}

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag);
}

export interface StaticAssets {
  fetch(request: Request): Promise<Response>;
}

/**
 * Serves the build output the way Cloudflare's static assets do with `html_handling: "none"` and
 * `not_found_handling: "none"`: exact paths only (no index files, no `.html` guessing), a strong
 * ETag with `If-None-Match` revalidation, `Cache-Control: public, max-age=0, must-revalidate`, the
 * headers from the build's `_headers` file, and an empty 404 for anything else. Only GET and HEAD.
 * The `_headers` file is read once, here. Throws when the folder or its `_headers` file is missing.
 */
export function staticAssets(dir: string): StaticAssets {
  let root: string;
  let rules: HeaderRule[];
  try {
    root = realpathSync.native(dir);
    if (!statSync(root).isDirectory()) throw new Error('not a folder');
    rules = parseHeadersFile(readFileSync(join(root, '_headers'), 'utf8'));
  } catch (error) {
    throw new ConfigError(`Cannot use ${dir} as the static files folder (${(error as Error).message}). Run the build first, or set ASSETS_DIR.`);
  }
  const etags = new Map<string, { size: number; mtimeMs: number; etag: string }>();

  async function locate(pathname: string): Promise<{ path: string; size: number; mtimeMs: number } | null> {
    const segments = safeSegments(pathname);
    if (!segments) return null;
    let real: string;
    try {
      real = await realpath(join(root, ...segments));
    } catch {
      return null;
    }
    const rel = relative(root, real);
    if (rel === '' || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return null;
    // Only the exact name asked for. On a case-insensitive filesystem another spelling (`/ADMIN/...`)
    // would reach the file past routes the core matches case-sensitively; this also rejects 8.3
    // short names and links that point elsewhere inside the root.
    if (rel !== segments.join(sep)) return null;
    // Checked on the resolved name: on Windows `_HEADERS` or a short 8.3 name reach the same file.
    if (!rel.includes(sep) && CONFIG_FILES.has(rel.toLowerCase())) return null;
    const info = await stat(real).catch(() => null);
    return info?.isFile() ? { path: real, size: info.size, mtimeMs: info.mtimeMs } : null;
  }

  return {
    async fetch(request) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
      }
      const pathname = new URL(request.url).pathname;
      const file = await locate(pathname);
      if (!file) return new Response(null, { status: 404 });

      let body: Buffer | null = null;
      let cached = etags.get(file.path);
      if (!cached || cached.size !== file.size || cached.mtimeMs !== file.mtimeMs) {
        body = await readFile(file.path);
        cached = { size: file.size, mtimeMs: file.mtimeMs, etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"` };
        etags.set(file.path, cached);
      }

      const headers = new Headers({
        'Content-Type': CONTENT_TYPES[extname(file.path).toLowerCase()] ?? 'application/octet-stream',
        'Cache-Control': CACHE_CONTROL,
        ETag: cached.etag,
      });
      applyRules(headers, rules, pathname);
      if (etagMatches(request.headers.get('If-None-Match'), cached.etag)) {
        return new Response(null, { status: 304, headers });
      }
      body ??= await readFile(file.path);
      headers.set('Content-Length', String(body.length));
      return new Response(request.method === 'HEAD' ? null : new Uint8Array(body), { status: 200, headers });
    },
  };
}
