import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertNoAdminInPrecache,
  BuildError,
  buildInstance,
  loadApp,
  MAX_FILE_BYTES,
  processHead,
  readAppsConfig,
  RUNTIME_PLACEHOLDER,
  themeCss,
  validateAppJson,
} from '../src/index';
import { makePng } from './make-png';

let dir: string;
let warnings: string[];
const warn = (m: string) => warnings.push(m);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'housekey-build-test-'));
  warnings = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const BASIC_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>T</title>
</head>
<body><script src="main.js"></script></body>
</html>
`;

function writeApp(name: string, appJson: Record<string, unknown> = {}, files: Record<string, string | Buffer> = {}): string {
  const folder = join(dir, name);
  const all: Record<string, string | Buffer> = {
    'app.json': JSON.stringify({ id: name, name: `App ${name}`, icon: 'icon.png', themeColor: '#112233', backgroundColor: '#ffffff', ...appJson }),
    'index.html': BASIC_HTML,
    'icon.png': makePng(512, 512),
    ...files,
  };
  for (const [rel, content] of Object.entries(all)) {
    const path = join(folder, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return folder;
}

const HEAD = { id: 'demo', version: 'abc123def4567890', title: 'Demo', themeColor: '#112233', appleTouchIcon: 'icons/touch icon.png' };

function head(html: string): string {
  return processHead(html, HEAD, warn);
}

describe('app.json validation', () => {
  it('rejects unknown keys', () => {
    expect(() => loadApp(writeApp('one', { colour: 'red' }), warn)).toThrow(/unknown key "colour"/);
  });

  it('rejects bad colours', () => {
    expect(() => loadApp(writeApp('one', { themeColor: 'blue' }), warn)).toThrow(/"themeColor" must be a colour/);
    expect(() => loadApp(writeApp('two', { backgroundColor: '#fff' }), warn)).toThrow(/"backgroundColor" must be a colour/);
  });

  it('rejects invalid ids and missing required fields', () => {
    expect(() => loadApp(writeApp('one', { id: 'Bad_Id' }), warn)).toThrow(/"id" must match/);
    expect(() => loadApp(writeApp('two', { name: undefined }), warn)).toThrow(/"name" is required/);
    expect(() => validateAppJson([], new Map(), warn)).toThrow(BuildError);
  });

  it('checks icons: PNG, square, at least 512 px, inside the folder', () => {
    expect(() => loadApp(writeApp('one', {}, { 'icon.png': makePng(256, 256) }), warn)).toThrow(/at least 512 px/);
    expect(() => loadApp(writeApp('two', {}, { 'icon.png': makePng(512, 600) }), warn)).toThrow(/must be square/);
    expect(() => loadApp(writeApp('three', {}, { 'icon.png': 'not a png' }), warn)).toThrow(/is not a PNG/);
    expect(() => loadApp(writeApp('four', { icon: '../four/icon.png' }), warn)).toThrow(/relative path inside the app folder/);
    expect(() => loadApp(writeApp('five', { icon: 'missing.png' }), warn)).toThrow(/not found/);
    expect(() => loadApp(writeApp('six', { appleTouchIcon: 'icon.png' }), warn)).toThrow(/must be 180x180/);
  });

  it('accepts optional fields and falls back to the icon for the Apple touch icon', () => {
    const app = loadApp(writeApp('one', { shortName: 'A very long short name', permissions: ['notes.read'], maskableIcon: 'm.png' }, { 'm.png': makePng(1024, 1024) }), warn);
    expect(app.entry).toMatchObject({ shortName: 'A very long short name', permissions: ['notes.read'], maskableIcon: { src: 'm.png', sizes: '1024x1024' } });
    expect(app.entry.document).toContain('<link rel="apple-touch-icon" href="/apps/one/icon.png">');
    expect(warnings.some((w) => w.includes('longer than 12 characters'))).toBe(true);
  });

  it('matches icon paths exactly, including case', () => {
    expect(() => loadApp(writeApp('one', { icon: 'ICON.PNG' }), warn)).toThrow(/file ICON.PNG not found/);
  });

  it('reads an app.json that starts with a byte order mark', () => {
    const folder = writeApp('one');
    writeFileSync(join(folder, 'app.json'), '\uFEFF' + readFileSync(join(folder, 'app.json'), 'utf8'));
    expect(loadApp(folder, warn).entry.id).toBe('one');
  });

  it('requires index.html', () => {
    const folder = writeApp('one');
    rmSync(join(folder, 'index.html'));
    expect(() => loadApp(folder, warn)).toThrow(/index.html is missing/);
  });
});

describe('head processing', () => {
  it('fails without a <head>', () => {
    expect(() => head('<!doctype html><html><body><p>x</p></body></html>')).toThrow(/no <head>/);
    expect(() => head('<p>just a fragment</p>')).toThrow(/no <head>/);
  });

  it('replaces the template defaults <base href="/"> and "./" silently, and leaves no duplicate', () => {
    for (const href of ['/', './']) {
      const out = head(`<!doctype html><html><head>\n<meta charset="utf-8">\n<base href="${href}" />\n<title>T</title>\n</head><body></body></html>`);
      expect(out.match(/<base /g)).toHaveLength(1);
      expect(out).toContain('<base href="/apps/demo/">');
      expect(out).not.toContain(`<base href="${href}" />`);
    }
    expect(warnings).toEqual([]);
  });

  it('warns when it replaces any other base', () => {
    const out = head('<html><head><base href="/x/"><title>T</title></head></html>');
    expect(out).toContain('<base href="/apps/demo/">');
    expect(warnings).toEqual(['<base href="/x/"> replaced by <base href="/apps/demo/">']);
  });

  it('replaces a base that already points at the app without a warning', () => {
    const out = head('<html><head><base href="/apps/demo/"><title>T</title></head></html>');
    expect(out.match(/<base /g)).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it("removes the app's own manifest, theme-color and Apple web-app tags with warnings", () => {
    const out = head(`<html><head>
<meta charset="utf-8">
<link rel="manifest" href="manifest.json">
<meta name="theme-color" content="#000000">
<link rel="apple-touch-icon" href="apple.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Mine">
<title>T</title>
</head></html>`);
    expect(out).not.toContain('manifest.json');
    expect(out).not.toContain('#000000');
    expect(out).not.toContain('apple.png');
    expect(out).not.toContain('content="Mine"');
    expect(out.match(/<link rel="manifest"/g)).toHaveLength(1);
    expect(out.match(/<meta name="theme-color"/g)).toHaveLength(1);
    expect(warnings).toHaveLength(5);
    expect(warnings[0]).toContain('removed <link rel="manifest">');
  });

  it('warns on serviceWorker.register and on root-absolute URLs outside the allowed prefixes', () => {
    head(`<html><head><title>T</title>
<link rel="stylesheet" href="/styles.css">
<link rel="stylesheet" href="/_hk/hk.css">
<script src="/apps/demo/ok.js"></script>
<script src="//cdn.example/x.js"></script>
<script>navigator.serviceWorker.register('sw.js')</script>
</head><body><img src="/api/me/avatar"><a href="/">home</a><img src="/images/x.png"></body></html>`);
    expect(warnings).toEqual([
      '<link href="/styles.css"> is root-absolute outside /apps/demo/; use a relative URL',
      '<img src="/images/x.png"> is root-absolute outside /apps/demo/; use a relative URL',
      'index.html registers a service worker; apps must not, the framework owns /sw.js',
    ]);
  });

  it('inserts the framework tags in order after <meta charset> and boot.js before the first script', () => {
    const out = head(`<!doctype html>
<html>
<head>
<title>T</title>
<meta charset="utf-8">
<script src="first.js"></script>
</head>
<body><script src="second.js"></script></body>
</html>`);
    const expected = [
      '<meta charset="utf-8">',
      '<base href="/apps/demo/">',
      '<link rel="manifest" href="/manifest/demo.webmanifest?v=abc123def4567890">',
      '<meta name="theme-color" content="#112233">',
      '<link rel="apple-touch-icon" href="/apps/demo/icons/touch%20icon.png">',
      '<meta name="apple-mobile-web-app-title" content="Demo">',
      '<meta name="apple-mobile-web-app-capable" content="yes">',
      '<meta name="mobile-web-app-capable" content="yes">',
      RUNTIME_PLACEHOLDER,
      '<script src="/_hk/boot.js" data-app="demo" data-version="abc123def4567890"></script>',
      '<script src="first.js"></script>',
    ].join('\n');
    expect(out).toContain(expected);
    expect(out.indexOf('boot.js')).toBeLessThan(out.indexOf('first.js'));
    expect(out.match(/boot\.js/g)).toHaveLength(1);
    expect(out.match(/<!--hk:runtime-->/g)).toHaveLength(1);
  });

  it('inserts at the start of <head> without <meta charset>, boot.js before a body script', () => {
    const out = head('<html><head><title>T</title></head><body><p>x</p><script src="app.js"></script></body></html>');
    expect(out).toMatch(/^<html><head>\n<base href="\/apps\/demo\/">/);
    expect(out).toContain('<p>x</p><script src="/_hk/boot.js" data-app="demo" data-version="abc123def4567890"></script>\n<script src="app.js">');
  });

  it('appends boot.js to the inserted block when there is no script', () => {
    const out = head('<html><head><title>T</title></head><body></body></html>');
    expect(out).toContain(`${RUNTIME_PLACEHOLDER}\n<script src="/_hk/boot.js"`);
  });

  it('keeps the rest of the document byte for byte', () => {
    const html = '<!DOCTYPE html>\r\n<html lang="x">\r\n<head>\r\n  <meta charset="utf-8" />\r\n  <base href="/" />\r\n  <title>Blazor</title>\r\n</head>\r\n<body>\r\n  <div id="app">Loading…</div>\r\n  <script src="_framework/blazor.webassembly.js"></script>\r\n</body>\r\n</html>\r\n';
    const out = head(html);
    expect(out).toContain('<title>Blazor</title>\r\n</head>\r\n<body>\r\n  <div id="app">Loading…</div>\r\n  <script src="/_hk/boot.js"');
    expect(out.startsWith('<!DOCTYPE html>\r\n<html lang="x">\r\n<head>\r\n  <meta charset="utf-8" />\n<base href="/apps/demo/">')).toBe(true);
    expect(out).not.toContain('<base href="/" />');
  });

  it('keeps the Apple status-bar style and startup images without a warning', () => {
    const out = head(`<html><head>
<meta charset="utf-8">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="apple-touch-startup-image" href="splash.png">
</head></html>`);
    expect(out).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">');
    expect(out).toContain('<link rel="apple-touch-startup-image" href="splash.png">');
    expect(warnings).toEqual([]);
  });

  it('inserts the whole block before a script that precedes <meta charset>', () => {
    const out = head('<html><head><script>1</script><meta charset="utf-8"><title>T</title></head></html>');
    const order = ['<base href=', '<link rel="manifest"', RUNTIME_PLACEHOLDER, '<script src="/_hk/boot.js"', '<script>1</script>', '<meta charset='].map((t) => out.indexOf(t));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(out.match(/boot\.js/g)).toHaveLength(1);
  });

  it('drops a leading byte order mark', () => {
    const out = head('\uFEFF<!doctype html><html><head><meta charset="utf-8"><title>T</title></head></html>');
    expect(out.startsWith('<!doctype html>')).toBe(true);
    expect(out).toContain('<base href="/apps/demo/">');
  });

  it('escapes the title', () => {
    const out = processHead('<html><head></head></html>', { ...HEAD, title: '"><script>x</script>' }, warn);
    expect(out).toContain('<meta name="apple-mobile-web-app-title" content="&quot;&gt;&lt;script&gt;x&lt;/script&gt;">');
  });
});

describe('app files', () => {
  it('fails on a file larger than 25 MiB', () => {
    const folder = writeApp('big', {}, { 'data.bin': '' });
    truncateSync(join(folder, 'data.bin'), MAX_FILE_BYTES + 1);
    expect(() => loadApp(folder, warn)).toThrow(/data.bin is larger than 25 MiB/);
  });

  it('skips .gz and .br files that have an uncompressed sibling, and index.html', () => {
    const app = loadApp(
      writeApp('one', {}, { 'main.js': 'x', 'main.js.gz': 'gz', 'main.js.br': 'br', 'only.wasm.gz': 'gz', 'sub/index.html': '<p>' }),
      warn,
    );
    expect(app.assets.map((f) => f.rel)).toEqual(['app.json', 'icon.png', 'main.js', 'only.wasm.gz', 'sub/index.html']);
  });

  it('warns when an app script registers a service worker', () => {
    loadApp(writeApp('one', {}, { 'main.js': "navigator.serviceWorker.register('/sw2.js')" }), warn);
    expect(warnings).toContain('one: main.js registers a service worker; apps must not, the framework owns /sw.js');
  });

  it('versions the whole folder', () => {
    const folder = writeApp('one');
    const before = loadApp(folder, warn).entry.version;
    writeFileSync(join(folder, 'extra.txt'), 'x');
    expect(loadApp(folder, warn).entry.version).not.toBe(before);
    expect(before).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('app folder hygiene', () => {
  it('does not publish dot-folders, dotfiles or node_modules, but keeps .well-known', () => {
    const folder = writeApp('one', {}, { '.env': 'SECRET=1', '.git/config': 'x', 'node_modules/a/index.js': 'x', '.well-known/x': 'x' });
    const app = loadApp(folder, warn);
    const rels = app.assets.map((f) => f.rel);
    expect(rels).not.toContain('.env');
    expect(rels).not.toContain('.git/config');
    expect(rels).not.toContain('node_modules/a/index.js');
    expect(rels).toContain('.well-known/x');
    expect(warnings).toContain(`${folder}: skipped 3 files in dot-folders or node_modules (e.g. .env)`);
    writeFileSync(join(folder, '.DS_Store'), 'x');
    expect(loadApp(folder, warn).entry.version).toBe(app.entry.version);
  });
});

describe('housekey.apps.json', () => {
  function config(apps: unknown): string {
    const file = join(dir, 'housekey.apps.json');
    writeFileSync(file, JSON.stringify({ apps }));
    return file;
  }

  it('resolves relative paths and accepts a byte order mark', () => {
    const file = config(['apps/hello']);
    writeFileSync(file, '\uFEFF' + readFileSync(file, 'utf8'));
    expect(readAppsConfig(file)).toEqual([join(dir, 'apps', 'hello')]);
  });

  it('rejects backslashes and absolute paths', () => {
    expect(() => readAppsConfig(config(['apps\\hello']))).toThrow(/use a relative path with forward slashes/);
    expect(() => readAppsConfig(config(['C:/apps/hello']))).toThrow(/use a relative path with forward slashes/);
    expect(() => readAppsConfig(config(['/srv/apps/hello']))).toThrow(/use a relative path with forward slashes/);
  });
});

describe('service worker precache', () => {
  it('rejects anything under admin/', () => {
    expect(() => assertNoAdminInPrecache(['_hk/boot.js', 'admin/app.js'])).toThrow(/admin\/app.js/);
    expect(() => assertNoAdminInPrecache(['_hk/boot.js', '_hk/admin-note.css'])).not.toThrow();
  });
});

describe('theme CSS', () => {
  it('derives readable text colours from the background', () => {
    expect(themeCss({ themeColor: '#2554d9', backgroundColor: '#ffffff' })).toContain('--hk-fg: #1c1917');
    expect(themeCss({ themeColor: '#ffd400', backgroundColor: '#101010' })).toMatch(/--hk-accent-fg: #000000;[\s\S]*--hk-fg: #f5f5f4/);
  });
});

describe('buildInstance', () => {
  function instance(apps: string[], extra: Record<string, unknown> = {}) {
    writeFileSync(join(dir, 'housekey.apps.json'), JSON.stringify({ apps, ...extra }));
    return { root: dir, outDir: join(dir, 'out'), registryFile: join(dir, 'gen/registry.ts'), warn };
  }

  it('builds the registry, app assets, theme CSS, framework files, the admin section and the service worker', async () => {
    writeApp('alpha', {}, { 'main.js': 'console.log(1)' });
    writeApp('beta', { themeColor: '#445566' });
    mkdirSync(join(dir, 'out/admin'), { recursive: true });
    writeFileSync(join(dir, 'out/admin/stale.js'), 'x');
    const result = await buildInstance(instance(['alpha', './beta']));

    expect(result.apps.map((a) => a.id)).toEqual(['alpha', 'beta']);
    const registry = readFileSync(join(dir, 'gen/registry.ts'), 'utf8');
    expect(registry).toContain("import type { HousekeyAppEntry } from '@housekey/core';");
    expect(registry).toContain('"id": "alpha"');
    expect(registry).toContain(RUNTIME_PLACEHOLDER);

    const out = join(dir, 'out');
    const sw = readFileSync(join(out, 'sw.js'), 'utf8');
    expect(existsSync(join(out, 'apps/alpha/main.js'))).toBe(true);
    expect(existsSync(join(out, 'apps/alpha/index.html'))).toBe(false);
    expect(readFileSync(join(out, '_hk/theme/beta.css'), 'utf8')).toContain('--hk-accent: #445566');
    for (const file of ['_hk/hk.css', '_hk/icon.svg', '_hk/boot.js', '_hk/client.js', '_hk/offline.html', '_hk/offline.js', '_hk/setup.js', 'sw.js']) {
      expect(existsSync(join(out, file)), file).toBe(true);
    }
    expect(existsSync(join(out, 'admin/stale.js'))).toBe(false);
    for (const file of ['admin/index.html', 'admin/manifest.webmanifest', 'admin/icon-512.png']) {
      expect(existsSync(join(out, file)), file).toBe(true);
    }
    const adminScripts = readdirSync(join(out, 'admin/assets')).filter((f) => f.endsWith('.js'));
    expect(adminScripts.length).toBeGreaterThan(0);

    expect(result.precache.sort()).toEqual(
      [
        '_hk/boot.js',
        '_hk/client.js',
        '_hk/hk.css',
        '_hk/icon.svg',
        '_hk/offline.html',
        '_hk/offline.js',
        '_hk/setup.js',
        '_hk/theme/alpha.css',
        '_hk/theme/beta.css',
      ].sort(),
    );
    expect(result.precache.some((u) => u.startsWith('admin/'))).toBe(false);
    for (const script of adminScripts) expect(sw).not.toContain(script);
    expect(sw).toContain('"_hk/offline.html"');
    expect(sw).not.toContain('__WB_MANIFEST');
    const offline = readFileSync(join(out, '_hk/offline.html'), 'utf8');
    expect(offline).toContain('<script src="/_hk/offline.js" defer></script>');
    expect(readFileSync(join(out, '_hk/offline.js'), 'utf8')).toContain('Je bent offline');
    expect(readFileSync(join(out, '_headers'), 'utf8')).toBe(
      "/*\n  X-Content-Type-Options: nosniff\n  X-Frame-Options: DENY\n  Content-Security-Policy: object-src 'none'; base-uri 'self'; frame-ancestors 'none'\n",
    );
  });

  it('writes only the registry with registryOnly', async () => {
    writeApp('alpha');
    const result = await buildInstance({ ...instance(['alpha']), registryOnly: true });
    expect(result.apps).toHaveLength(1);
    expect(existsSync(join(dir, 'gen/registry.ts'))).toBe(true);
    expect(existsSync(join(dir, 'out'))).toBe(false);
  });

  it('marks the configured default app in the registry', async () => {
    writeApp('alpha');
    writeApp('beta');
    const result = await buildInstance({ ...instance(['alpha', 'beta'], { defaultApp: 'beta' }), registryOnly: true });
    expect(result.apps.map((a) => [a.id, a.default])).toEqual([['alpha', undefined], ['beta', true]]);
    expect(readFileSync(join(dir, 'gen/registry.ts'), 'utf8')).toContain('"default": true');
    const single = await buildInstance({ ...instance(['alpha']), registryOnly: true });
    expect(single.apps[0]!.default).toBeUndefined();
  });

  it('rejects a default app that is not listed or not an app id', async () => {
    writeApp('alpha');
    await expect(buildInstance({ ...instance(['alpha'], { defaultApp: 'beta' }), registryOnly: true })).rejects.toThrow(/"defaultApp" "beta" is not one of the listed apps/);
    for (const bad of [42, '', 'Not An Id']) {
      await expect(buildInstance({ ...instance(['alpha'], { defaultApp: bad }), registryOnly: true })).rejects.toThrow(/"defaultApp" must be an app id/);
    }
  });

  it('rejects duplicate app ids, unknown config keys and missing folders', async () => {
    writeApp('alpha');
    writeApp('copy', { id: 'alpha' });
    await expect(buildInstance(instance(['alpha', 'copy']))).rejects.toThrow(/app id "alpha" is used by both/);
    await expect(buildInstance(instance(['alpha'], { modules: [] }))).rejects.toThrow(/unknown key "modules"/);
    await expect(buildInstance(instance(['nope']))).rejects.toThrow(/not found/);
  });

  it('fails with a hint when the admin section was not built', async () => {
    writeApp('alpha');
    await expect(buildInstance({ ...instance(['alpha']), adminDir: join(dir, 'no-admin') })).rejects.toThrow("npm run build -w @housekey/admin-ui");
  });
});
