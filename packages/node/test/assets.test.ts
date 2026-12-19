import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseHeadersFile, staticAssets, type StaticAssets } from '../src/assets';
import { ConfigError } from '../src/config';

const HEADERS = `# comment
/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  X-Test: all
/apps/:app/*
  X-Test: app
  ! X-Frame-Options
/sw.js
  Cache-Control: no-cache
`;

let base: string;
let root: string;
let assets: StaticAssets;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'hk-node-assets-'));
  root = join(base, 'assets');
  mkdirSync(join(root, 'apps/notes'), { recursive: true });
  mkdirSync(join(root, '.hidden'), { recursive: true });
  mkdirSync(join(root, 'admin'), { recursive: true });
  writeFileSync(join(root, 'admin/index.html'), '<!doctype html><title>Admin</title>');
  mkdirSync(join(base, 'outside'));
  writeFileSync(join(root, '_headers'), HEADERS);
  writeFileSync(join(root, 'sw.js'), 'self.addEventListener("fetch", () => {});');
  writeFileSync(join(root, 'apps/notes/index.html'), '<!doctype html><title>Notes</title>');
  writeFileSync(join(root, 'apps/notes/app.js'), 'console.log("notes");');
  writeFileSync(join(root, 'apps/notes/icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(root, '.hidden/file.txt'), 'hidden');
  writeFileSync(join(base, 'outside/secret.txt'), 'SECRET');
  writeFileSync(join(base, 'secret.txt'), 'SECRET');
  // A junction needs no extra rights on Windows; elsewhere the type is ignored.
  symlinkSync(join(base, 'outside'), join(root, 'linked'), 'junction');
  symlinkSync(join(root, 'admin'), join(root, 'alias'), 'junction');
  assets = staticAssets(root);
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

const get = (path: string, init?: RequestInit) => assets.fetch(new Request(`https://hk.test${path}`, init));

describe('staticAssets', () => {
  it('serves files with their content type, a strong ETag and revalidation-only caching', async () => {
    const res = await get('/apps/notes/app.js');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('console.log("notes");');
    expect(res.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
    expect(res.headers.get('ETag')).toMatch(/^"[0-9a-f]{32}"$/);
    expect(res.headers.get('Last-Modified')).toBeNull();
    expect((await get('/apps/notes/index.html')).headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect((await get('/apps/notes/icon.png')).headers.get('Content-Type')).toBe('image/png');
  });

  it('answers a matching If-None-Match with 304 and no body', async () => {
    const etag = (await get('/apps/notes/app.js')).headers.get('ETag')!;
    const res = await get('/apps/notes/app.js', { headers: { 'If-None-Match': `W/"other", ${etag}` } });
    expect(res.status).toBe(304);
    expect(await res.text()).toBe('');
    expect(res.headers.get('ETag')).toBe(etag);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect((await get('/apps/notes/app.js', { headers: { 'If-None-Match': '"stale"' } })).status).toBe(200);
  });

  it('applies the _headers rules: defaults overridden, values combined, headers detached', async () => {
    const app = await get('/apps/notes/app.js');
    expect(app.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(app.headers.get('X-Test')).toBe('all, app');
    expect(app.headers.get('X-Frame-Options')).toBeNull();
    const sw = await get('/sw.js');
    expect(sw.headers.get('Cache-Control')).toBe('no-cache');
    expect(sw.headers.get('X-Frame-Options')).toBe('DENY');
    expect(sw.headers.get('X-Test')).toBe('all');
  });

  it('never serves _headers or other configuration files, whatever the spelling', async () => {
    for (const path of ['/_headers', '/_HEADERS', '/_Headers', '/_headers.', '/_headers%20', '/%5fheaders', '/_redirects', '/_routes.json']) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).toBe('');
    }
  });

  it('never leaves the asset root: dot segments, encoded slashes and backslashes, symlinks', async () => {
    const attempts = [
      '/%2e%2e/secret.txt',
      '/..%2fsecret.txt',
      '/%2e%2e%2fsecret.txt',
      '/apps/..%2f..%2fsecret.txt',
      '/..%5csecret.txt',
      '/apps/..%5c..%5csecret.txt',
      '/%252e%252e/secret.txt',
      '/apps/%2e%2e/%2e%2e/secret.txt',
      '/linked/secret.txt',
      '/apps/notes/%00app.js',
      '/C:%5cWindows%5cwin.ini',
      '/.hidden/file.txt',
      '/apps//notes/app.js',
    ];
    for (const path of attempts) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain('SECRET');
    }
  });

  it('serves a file only under its exact name, so another spelling never gets past case-sensitive routes', async () => {
    expect((await get('/admin/index.html')).status).toBe(200);
    for (const path of ['/ADMIN/index.html', '/Admin/Index.html', '/SW.JS', '/Apps/notes/app.js']) {
      expect((await get(path)).status, path).toBe(404);
    }
  });

  it('does not serve a file through a link inside the root', async () => {
    expect((await get('/alias/index.html')).status).toBe(404);
  });

  it('serves exact files only: no folders, no index or .html guessing', async () => {
    for (const path of ['/', '/apps/notes', '/apps/notes/', '/apps/notes/index', '/missing.js']) {
      expect((await get(path)).status, path).toBe(404);
    }
  });

  it('answers HEAD without a body and refuses other methods', async () => {
    const head = await get('/sw.js', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('Content-Length')).toBe(String('self.addEventListener("fetch", () => {});'.length));
    expect(await head.text()).toBe('');
    const post = await get('/sw.js', { method: 'POST', body: 'x' });
    expect(post.status).toBe(405);
    expect(post.headers.get('Allow')).toBe('GET, HEAD');
  });

  it('refuses to start without the folder or its _headers file', () => {
    expect(() => staticAssets(join(base, 'missing'))).toThrow(ConfigError);
    expect(() => staticAssets(join(base, 'missing'))).toThrow(/Run the build first, or set ASSETS_DIR/);
    expect(() => staticAssets(join(base, 'outside'))).toThrow(/_headers/);
  });
});

describe('parseHeadersFile', () => {
  it('reads the file the build writes', () => {
    const rules = parseHeadersFile("/*\n  X-Content-Type-Options: nosniff\n  Content-Security-Policy: object-src 'none'; base-uri 'self'\n");
    expect(rules).toHaveLength(1);
    expect(rules[0]!.pattern.test('/any/path.js')).toBe(true);
    expect(rules[0]!.set).toEqual([
      ['X-Content-Type-Options', 'nosniff'],
      ['Content-Security-Policy', "object-src 'none'; base-uri 'self'"],
    ]);
  });

  it('rejects what it cannot apply', () => {
    expect(() => parseHeadersFile('https://example.com/*\n  X-A: b\n')).toThrow(/line 1/);
    expect(() => parseHeadersFile('  X-A: b\n')).toThrow(/without a path pattern/);
    expect(() => parseHeadersFile('/*\n  no colon\n')).toThrow(/Name: value/);
  });
});
