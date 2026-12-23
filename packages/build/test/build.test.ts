import { createHash } from 'node:crypto';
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
  resolveAppPath,
} from '../src/index';
import { AppRegistry } from '@housekey/core/internal';
import { makePng } from './make-png';

let dir: string;
let warnings: string[];
let infos: string[];
const warn = (m: string) => warnings.push(m);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'housekey-build-test-'));
  warnings = [];
  infos = [];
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

function writeApp(name: string, manifest: Record<string, unknown> = {}, files: Record<string, string | Buffer> = {}): string {
  const folder = join(dir, name);
  const all: Record<string, string | Buffer> = {
    'manifest.webmanifest': JSON.stringify({
      name: `App ${name}`,
      icons: [{ src: 'icon.png', sizes: '512x512', type: 'image/png' }],
      theme_color: '#112233',
      background_color: '#ffffff',
      housekey: { id: name },
      ...manifest,
    }),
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

function htmlWith(headTags: string): string {
  return BASIC_HTML.replace('<title>T</title>', `<title>T</title>\n${headTags}`);
}

const icon = (src: string, extra: Record<string, unknown> = {}) => ({ src, ...extra });

describe('finding the web app manifest', () => {
  it('reads the manifest that <link rel="manifest"> points to, and logs which one', () => {
    const folder = writeApp('one', { housekey: { id: 'wrong-one' } }, {
      'index.html': htmlWith('<link rel="manifest" href="app.webmanifest?v=3">'),
      'app.webmanifest': JSON.stringify({ name: 'Linked', icons: [icon('icon.png')], theme_color: '#123456', background_color: '#ffffff', housekey: { id: 'linked' } }),
    });
    const app = loadApp(folder, warn, (m) => infos.push(m));
    expect(app.entry).toMatchObject({ id: 'linked', name: 'Linked' });
    expect(infos).toEqual(['linked: manifest app.webmanifest (linked from index.html)']);
  });

  it('falls back to manifest.webmanifest, then manifest.json, when index.html has no link', () => {
    expect(loadApp(writeApp('one'), warn, (m) => infos.push(m)).entry.id).toBe('one');
    const folder = writeApp('two');
    writeFileSync(join(folder, 'manifest.json'), readFileSync(join(folder, 'manifest.webmanifest')));
    rmSync(join(folder, 'manifest.webmanifest'));
    expect(loadApp(folder, warn, (m) => infos.push(m)).entry.id).toBe('two');
    expect(infos).toEqual([
      'one: manifest manifest.webmanifest (no <link rel="manifest"> in index.html, default name)',
      'two: manifest manifest.json (no <link rel="manifest"> in index.html, default name)',
    ]);
  });

  it('reads a root-absolute link (Vite with the default base) from the folder root', () => {
    const folder = writeApp('one', {}, { 'index.html': htmlWith('<link rel="manifest" href="/manifest.webmanifest">') });
    expect(loadApp(folder, warn).entry.id).toBe('one');
  });

  it('resolves icons relative to a manifest in a subfolder', () => {
    const manifest = { name: 'Sub', icons: [icon('icons/big.png'), icon('../top.png', { purpose: 'maskable' })], theme_color: '#123456', background_color: '#ffffff', housekey: { id: 'sub' } };
    const folder = writeApp('one', {}, {
      'index.html': htmlWith('<link rel="manifest" href="./pwa/app.webmanifest">'),
      'pwa/app.webmanifest': JSON.stringify(manifest),
      'pwa/icons/big.png': makePng(600, 600),
      'top.png': makePng(512, 512),
    });
    rmSync(join(folder, 'manifest.webmanifest'));
    const app = loadApp(folder, warn);
    expect(app.entry.icon).toEqual({ src: 'pwa/icons/big.png', sizes: '600x600' });
    expect(app.entry.maskableIcon).toEqual({ src: 'top.png', sizes: '512x512' });
    expect(app.entry.document).toContain('<link rel="apple-touch-icon" href="/apps/sub/pwa/icons/big.png">');
  });

  it('fails clearly when the manifest is missing or the link points nowhere', () => {
    const folder = writeApp('one');
    rmSync(join(folder, 'manifest.webmanifest'));
    expect(() => loadApp(folder, warn)).toThrow(/no web app manifest: add manifest.webmanifest .*"housekey" member/);
    const linked = writeApp('two', {}, { 'index.html': htmlWith('<link rel="manifest" href="Manifest.webmanifest">') });
    expect(() => loadApp(linked, warn)).toThrow(/index.html links the manifest Manifest.webmanifest, which is not in the folder/);
    const remote = writeApp('three', {}, { 'index.html': htmlWith('<link rel="manifest" href="https://example.com/m.json">') });
    expect(() => loadApp(remote, warn)).toThrow(/must be a path inside the app folder, not a URL/);
    const outside = writeApp('four', {}, { 'index.html': htmlWith('<link rel="manifest" href="../four/manifest.webmanifest">') });
    expect(() => loadApp(outside, warn)).toThrow(/must stay inside the app folder/);
  });

  it('tells how to migrate a folder that only has app.json', () => {
    const folder = writeApp('one', {}, { 'app.json': JSON.stringify({ id: 'one', name: 'One', icon: 'icon.png', themeColor: '#112233', backgroundColor: '#ffffff' }) });
    rmSync(join(folder, 'manifest.webmanifest'));
    expect(() => loadApp(folder, warn)).toThrow(/app\.json is no longer supported.*"theme_color".*"housekey" member.*<link rel="manifest" href="manifest.webmanifest">.*delete app\.json/);
  });

  it('adds the migration steps to a dangling manifest link when app.json is still there', () => {
    const folder = writeApp('one', {}, { 'index.html': htmlWith('<link rel="manifest" href="manifest.webmanifest">'), 'app.json': '{}' });
    rmSync(join(folder, 'manifest.webmanifest'));
    expect(() => loadApp(folder, warn)).toThrow(/which is not in the folder .*; this folder still has app\.json: app\.json is no longer supported/);
  });

  it('refuses a default-name file that is not a web app manifest', () => {
    const folder = writeApp('one');
    rmSync(join(folder, 'manifest.webmanifest'));
    writeFileSync(join(folder, 'manifest.json'), JSON.stringify({ 'src/main.ts': { file: 'assets/main.js' } }));
    expect(() => loadApp(folder, warn)).toThrow(/manifest\.json does not look like a web app manifest \(a build tool's asset manifest\?\); link yours with <link rel="manifest"/);
  });

  it('checks file sizes before reading the manifest', () => {
    const folder = writeApp('one', {}, { 'index.html': htmlWith('<link rel="manifest" href="big.webmanifest">'), 'big.webmanifest': '' });
    truncateSync(join(folder, 'big.webmanifest'), MAX_FILE_BYTES + 1);
    expect(() => loadApp(folder, warn)).toThrow(/big\.webmanifest is larger than 25 MiB/);
  });

  it('warns about a leftover app.json next to a manifest', () => {
    loadApp(writeApp('one', {}, { 'app.json': '{}' }), warn);
    expect(warnings).toContain('one: app.json is no longer read and is published as a plain file; delete it (Housekey\'s fields are in manifest.webmanifest)');
  });

  it('reads a manifest that starts with a byte order mark and reports invalid JSON', () => {
    const folder = writeApp('one');
    writeFileSync(join(folder, 'manifest.webmanifest'), '\uFEFF' + readFileSync(join(folder, 'manifest.webmanifest'), 'utf8'));
    expect(loadApp(folder, warn).entry.id).toBe('one');
    writeFileSync(join(folder, 'manifest.webmanifest'), '{ nope');
    expect(() => loadApp(folder, warn)).toThrow(/cannot read manifest.webmanifest/);
    writeFileSync(join(folder, 'manifest.webmanifest'), '[]');
    expect(() => loadApp(folder, warn)).toThrow(/manifest.webmanifest must be a JSON object/);
  });

  it('removes the link it read from the document without a warning and inserts the framework link', () => {
    const folder = writeApp('one', {}, { 'index.html': htmlWith('<link rel="manifest" href="manifest.webmanifest">') });
    const app = loadApp(folder, warn);
    expect(app.entry.document).not.toContain('href="manifest.webmanifest"');
    expect(app.entry.document).toContain(`<link rel="manifest" href="/manifest/one.webmanifest?v=${app.entry.version}">`);
    expect(warnings).toEqual([]);
  });

  it('uses the first of several manifest links, with a warning', () => {
    const folder = writeApp('one', {}, { 'index.html': htmlWith('<link rel="manifest" href="manifest.webmanifest">\n<link rel="manifest" href="other.json">') });
    loadApp(folder, warn);
    expect(warnings.some((w) => w.includes('2 <link rel="manifest"> elements; the first one is used'))).toBe(true);
  });

  it('requires index.html', () => {
    const folder = writeApp('one');
    rmSync(join(folder, 'index.html'));
    expect(() => loadApp(folder, warn)).toThrow(/index.html is missing/);
  });
});

describe('Housekey fields in the "housekey" member', () => {
  it('requires the member, an id, and a valid id', () => {
    expect(() => loadApp(writeApp('one', { housekey: undefined }), warn)).toThrow(/"housekey" member is missing; add Housekey's fields, for example "housekey": \{ "id": "my-app" \}/);
    expect(() => loadApp(writeApp('two', { housekey: {} }), warn)).toThrow(/"housekey.id" is required/);
    expect(() => loadApp(writeApp('three', { housekey: { id: 'Bad_Id' } }), warn)).toThrow(/"housekey.id" must be 2 to 32 lowercase letters, digits or dashes, starting with a letter \(for example "my-app"\)/);
    expect(() => loadApp(writeApp('four', { housekey: ['x'] }), warn)).toThrow(/"housekey" must be an object/);
  });

  it('rejects unknown keys in the member but ignores unknown standard members', () => {
    expect(() => loadApp(writeApp('one', { housekey: { id: 'one', colour: 'red' } }), warn)).toThrow(/unknown key "housekey.colour" \(allowed: id, permissions, description, join, welcome, previewName, install; name, icons and colours are standard members outside "housekey"\)/);
    const app = loadApp(writeApp('two', { orientation: 'portrait', screenshots: [], shortcuts: [{ name: 'x', url: '/x' }], lang: 'en', categories: ['x'] }), warn);
    expect(app.entry.id).toBe('two');
    expect(warnings).toEqual([]);
  });

  it('validates permissions and drops duplicates', () => {
    expect(() => loadApp(writeApp('one', { housekey: { id: 'one', permissions: ['notes.read', 'Bad Permission'] } }), warn)).toThrow(/"housekey.permissions" must be an array .*; "Bad Permission" is not one/);
    expect(() => loadApp(writeApp('two', { housekey: { id: 'two', permissions: 'notes.read' } }), warn)).toThrow(/"housekey.permissions" must be an array/);
    const app = loadApp(writeApp('three', { housekey: { id: 'three', permissions: ['notes.read', 'notes.read', 'chores.write'] } }), warn);
    expect(app.entry.permissions).toEqual(['notes.read', 'chores.write']);
    expect(loadApp(writeApp('four'), warn).entry.permissions).toEqual([]);
  });

  it('takes the admin description from the member, else from the standard member, and serves only the standard one', () => {
    const both = loadApp(writeApp('one', { description: 'Standard', housekey: { id: 'one', description: 'For the admin' } }), warn).entry;
    expect(both).toMatchObject({ description: 'For the admin', manifestDescription: 'Standard' });
    expect(JSON.parse(new AppRegistry([both]).manifestJson('one')!)).toMatchObject({ description: 'Standard' });
    const memberOnly = loadApp(writeApp('five', { housekey: { id: 'five', description: 'For the admin' } }), warn).entry;
    expect(memberOnly.description).toBe('For the admin');
    expect(memberOnly.manifestDescription).toBeUndefined();
    expect(JSON.parse(new AppRegistry([memberOnly]).manifestJson('five')!)).not.toHaveProperty('description');
    expect(loadApp(writeApp('two', { description: 'Standard' }), warn).entry).toMatchObject({ description: 'Standard', manifestDescription: 'Standard' });
    expect(loadApp(writeApp('three'), warn).entry.description).toBeUndefined();
    expect(() => loadApp(writeApp('four', { housekey: { id: 'four', description: 'x'.repeat(201) } }), warn)).toThrow(/"housekey.description" is longer than 200 characters/);
  });

  it('ignores an unusable standard description with a warning', () => {
    for (const [name, description] of [['one', 'x'.repeat(201)], ['two', 5]] as const) {
      warnings = [];
      const app = loadApp(writeApp(name, { description }), warn);
      expect(app.entry.description).toBeUndefined();
      expect(app.entry.manifestDescription).toBeUndefined();
      expect(warnings).toEqual([`${name}: "description" is not a non-empty text of at most 200 characters; it is ignored`]);
    }
  });

  it("never takes the app id, start URL, scope or display from the manifest's own members", () => {
    const app = loadApp(
      writeApp('one', {
        id: './',
        start_url: './index.html',
        scope: '/elsewhere/',
        display: 'fullscreen',
        protocol_handlers: [{ protocol: 'web+x', url: '/x?%s' }],
        share_target: { action: '/share' },
        related_applications: [{ platform: 'play', id: 'x' }],
        shortcuts: [{ name: 'x', url: '/x' }],
      }),
      warn,
    );
    expect(app.entry.id).toBe('one');
    expect(JSON.stringify(app.entry)).not.toMatch(/start_url|scope|fullscreen|elsewhere|index\.html|share|web\+x|play/);
    const manifest = JSON.parse(new AppRegistry([app.entry]).manifestJson('one')!) as Record<string, unknown>;
    expect(manifest).toMatchObject({ id: '/', start_url: '/', scope: '/', display: 'standalone', name: 'App one' });
    expect(Object.keys(manifest).sort()).toEqual(['background_color', 'display', 'icons', 'id', 'name', 'scope', 'short_name', 'start_url', 'theme_color']);
  });
});

describe('standard manifest members', () => {
  it('requires a name, falls back to short_name, and warns about a long short_name', () => {
    expect(() => loadApp(writeApp('one', { name: undefined }), warn)).toThrow(/"name" is required/);
    expect(() => loadApp(writeApp('two', { name: 42 }), warn)).toThrow(/"name" must be a non-empty string/);
    expect(loadApp(writeApp('three', { name: undefined, short_name: 'Three' }), warn).entry).toMatchObject({ name: 'Three', shortName: 'Three' });
    expect(loadApp(writeApp('four', { short_name: 'A very long short name' }), warn).entry.shortName).toBe('A very long short name');
    expect(warnings).toContain('four: "short_name" is longer than 12 characters and may be cut off on home screens');
    expect(() => loadApp(writeApp('five', { name: 'x'.repeat(201) }), warn)).toThrow(/"name" is longer than 200 characters/);
  });

  it('accepts #rgb and #rrggbb colours and normalises them to lower-case #rrggbb', () => {
    const app = loadApp(writeApp('one', { theme_color: '#ABC', background_color: '#FfEeDd' }), warn);
    expect(app.entry).toMatchObject({ themeColor: '#aabbcc', backgroundColor: '#ffeedd' });
  });

  it('rejects other colour forms and missing colours', () => {
    for (const bad of ['blue', 'rgb(0, 0, 0)', '#12345', '#11223344', 42]) {
      expect(() => loadApp(writeApp('one', { theme_color: bad }), warn), String(bad)).toThrow(/"theme_color" must be a colour like #2554d9 or #fff/);
      expect(() => loadApp(writeApp('one', { theme_color: bad }), warn), String(bad)).toThrow(`, not ${JSON.stringify(bad)}`);
    }
    expect(() => loadApp(writeApp('two', { background_color: undefined }), warn)).toThrow(/"background_color" is required/);
    expect(() => loadApp(writeApp('three', { theme_color: undefined }), warn)).toThrow(/"theme_color" is required/);
  });
});

describe('manifest icons', () => {
  it('uses purpose "maskable" as the maskable icon and handles "any maskable"', () => {
    const app = loadApp(writeApp('one', { icons: [icon('icon.png'), icon('m.png', { purpose: 'maskable' })] }, { 'm.png': makePng(1024, 1024) }), warn);
    expect(app.entry.icon).toEqual({ src: 'icon.png', sizes: '512x512' });
    expect(app.entry.maskableIcon).toEqual({ src: 'm.png', sizes: '1024x1024' });
    const both = loadApp(writeApp('two', { icons: [icon('icon.png', { purpose: 'any maskable' })] }), warn);
    expect(both.entry.icon).toEqual({ src: 'icon.png', sizes: '512x512' });
    expect(both.entry.maskableIcon).toEqual({ src: 'icon.png', sizes: '512x512' });
    const none = loadApp(writeApp('three'), warn);
    expect(none.entry.maskableIcon).toBeUndefined();
  });

  it('picks the largest usable icon, ignores smaller ones and monochrome icons, and trusts the PNG over "sizes"', () => {
    const icons = [
      icon('small.png', { sizes: '1024x1024' }),
      icon('icon.png', { sizes: '192x192' }),
      icon('big.png', { sizes: 'any' }),
      icon('mono.png', { purpose: 'monochrome' }),
    ];
    const app = loadApp(writeApp('one', { icons }, { 'small.png': makePng(192, 192), 'big.png': makePng(768, 768), 'mono.png': 'not even a png' }), warn);
    expect(app.entry.icon).toEqual({ src: 'big.png', sizes: '768x768' });
    expect(warnings).toEqual([]);
  });

  it('fails when no icon is usable: too small, not square, not a PNG', () => {
    expect(() => loadApp(writeApp('one', {}, { 'icon.png': makePng(256, 256) }), warn)).toThrow(/no usable icon: icon.png must be at least 512 px \(is 256x256\)/);
    expect(() => loadApp(writeApp('two', {}, { 'icon.png': makePng(512, 600) }), warn)).toThrow(/icon.png must be square \(is 512x600\)/);
    expect(() => loadApp(writeApp('three', {}, { 'icon.png': 'not a png' }), warn)).toThrow(/icon.png is not a PNG/);
    expect(() => loadApp(writeApp('four', { icons: [icon('logo.svg', { type: 'image/svg+xml', sizes: 'any' })] }, { 'logo.svg': '<svg/>' }), warn)).toThrow(/logo.svg is not a PNG/);
    expect(() => loadApp(writeApp('five', { icons: [icon('icon.png', { purpose: 'maskable' })] }), warn)).toThrow(/needs an icon with purpose "any"/);
    expect(() => loadApp(writeApp('six', { icons: [] }), warn)).toThrow(/"icons" must list at least one/);
    expect(() => loadApp(writeApp('seven', { icons: undefined }), warn)).toThrow(/"icons" must list at least one/);
  });

  it('warns about unusable icons next to a usable one', () => {
    const icons = [icon('icon.png'), icon('wide.png'), icon('logo.svg'), icon('favicon.ico'), icon('m.png', { purpose: 'maskable' })];
    const app = loadApp(writeApp('one', { icons }, { 'wide.png': makePng(1024, 512), 'logo.svg': '<svg/>', 'favicon.ico': 'x', 'm.png': makePng(192, 192) }), warn);
    expect(app.entry.icon.src).toBe('icon.png');
    expect(app.entry.maskableIcon).toBeUndefined();
    expect(warnings).toEqual([
      'one: icon wide.png must be square (is 1024x512); it is not used',
      'one: no usable maskable icon (m.png must be at least 512 px (is 192x192)); the served manifest has none',
    ]);
  });

  it('rejects icon paths outside the folder, with a query, as URLs, or with the wrong case', () => {
    expect(() => loadApp(writeApp('one', { icons: [icon('../one/icon.png')] }), warn)).toThrow(/"icons\[0\].src" must stay inside the app folder/);
    expect(() => loadApp(writeApp('two', { icons: [icon('icon.png?v=1')] }), warn)).toThrow(/"icons\[0\].src" must not have a query or fragment/);
    expect(() => loadApp(writeApp('three', { icons: [icon('https://example.com/icon.png')] }), warn)).toThrow(/not a URL/);
    expect(() => loadApp(writeApp('four', { icons: [icon('ICON.PNG')] }), warn)).toThrow(/file ICON.PNG not found \(paths are case-sensitive/);
    expect(() => loadApp(writeApp('five', { icons: [icon('icon.png'), icon('missing.png')] }), warn)).toThrow(/"icons\[1\]": file missing.png not found/);
  });

  it('skips malformed icon entries with a warning', () => {
    const app = loadApp(writeApp('one', { icons: [{ purpose: ['any'], src: 'x.png' }, icon('icon.png')] }), warn);
    expect(app.entry.icon.src).toBe('icon.png');
    expect(warnings).toEqual(['one: "icons[0]" is not a valid icon entry; it is ignored']);
    expect(() => loadApp(writeApp('two', { icons: [{ src: 5 }] }), warn)).toThrow(/needs an icon with purpose "any"/);
    expect(() => loadApp(writeApp('three', { icons: [{ sizes: '512x512' }] }), warn)).toThrow(/needs an icon with purpose "any"/);
  });

  it('only uses files whose name ends in .png', () => {
    expect(() => loadApp(writeApp('one', { icons: [icon('icon.svg')] }, { 'icon.svg': makePng(512, 512) }), warn)).toThrow(/icon.svg is not a PNG/);
    expect(loadApp(writeApp('two', { icons: [icon('ICON2.PNG')] }, { 'ICON2.PNG': makePng(512, 512) }), warn).entry.icon.src).toBe('ICON2.PNG');
  });

  it('decodes percent-escapes and accepts ./ and root-absolute icon paths', () => {
    const app = loadApp(writeApp('one', { icons: [icon('./my%20icon.png'), icon('/icon.png', { purpose: 'maskable' })] }, { 'my icon.png': makePng(512, 512) }), warn);
    expect(app.entry.icon.src).toBe('my icon.png');
    expect(app.entry.maskableIcon?.src).toBe('icon.png');
  });
});

describe('Apple touch icon', () => {
  it('uses the smallest usable <link rel="apple-touch-icon"> of at least 180 px, else the app icon', () => {
    const links = '<link rel="apple-touch-icon" sizes="512x512" href="icon.png">\n<link rel="apple-touch-icon" href="touch.png">\n<link rel="apple-touch-icon" href="tiny.png">';
    const app = loadApp(writeApp('one', {}, { 'index.html': htmlWith(links), 'touch.png': makePng(192, 192), 'tiny.png': makePng(120, 120) }), warn);
    expect(app.entry.document).toContain('<link rel="apple-touch-icon" href="/apps/one/touch.png">');
    expect(app.entry.document).not.toContain('tiny.png');
    expect(warnings).toEqual(['one: <link rel="apple-touch-icon" href="tiny.png">: tiny.png must be at least 180 px (is 120x120); it is not used']);
    const fallback = loadApp(writeApp('two'), warn);
    expect(fallback.entry.document).toContain('<link rel="apple-touch-icon" href="/apps/two/icon.png">');
  });

  it('falls back to the app icon with a warning when the linked file is missing', () => {
    const app = loadApp(writeApp('one', {}, { 'index.html': htmlWith('<link rel="apple-touch-icon" href="Apple.png">') }), warn);
    expect(app.entry.document).toContain('<link rel="apple-touch-icon" href="/apps/one/icon.png">');
    expect(warnings).toEqual(['one: <link rel="apple-touch-icon" href="Apple.png">: file Apple.png not found (paths are case-sensitive); it is not used']);
  });
});

describe('resolveAppPath', () => {
  it('resolves against the base folder and refuses to leave the app folder', () => {
    expect(resolveAppPath('a/b.png', 'pwa')).toEqual({ path: 'pwa/a/b.png' });
    expect(resolveAppPath('../b.png', 'pwa')).toEqual({ path: 'b.png' });
    expect(resolveAppPath('/b.png', 'pwa')).toEqual({ path: 'b.png' });
    expect(resolveAppPath('../../b.png', 'pwa')).toEqual({ error: 'must stay inside the app folder' });
    expect(resolveAppPath('b.png#x', '', { allowQuery: true })).toEqual({ path: 'b.png' });
    expect(resolveAppPath('a\\b.png', '')).toEqual({ error: 'must use forward slashes' });
    expect(resolveAppPath('a%2Fb.png', '')).toEqual({ error: 'has an encoded slash' });
    expect(resolveAppPath('%E0%A4%A.png', '')).toEqual({ error: 'has an invalid percent-escape' });
    expect(resolveAppPath('dir/', '')).toEqual({ error: 'must name a file' });
    expect(resolveAppPath('data:image/png;base64,AAAA', '')).toEqual({ error: 'must be a path inside the app folder, not a URL' });
    expect(resolveAppPath('C:/x.png', '')).toEqual({ error: 'must be a path inside the app folder, not a URL' });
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
      '<link href="/styles.css"> is root-absolute outside /apps/demo/; use a relative URL (with Vite, set base: \'./\')',
      '<img src="/images/x.png"> is root-absolute outside /apps/demo/; use a relative URL (with Vite, set base: \'./\')',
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
    expect(app.assets.map((f) => f.rel)).toEqual(['icon.png', 'main.js', 'manifest.webmanifest', 'only.wasm.gz', 'sub/index.html']);
  });

  it('warns when an app script registers a service worker', () => {
    loadApp(writeApp('one', {}, { 'main.js': "navigator.serviceWorker.register('/sw2.js')" }), warn);
    expect(warnings).toContain('one: main.js registers a service worker; apps must not, the framework owns /sw.js');
  });

  it("doesn't warn about the framework's own service worker, which the toolkit registers for notifications", () => {
    loadApp(writeApp('one', {}, { 'main.js': 'navigator.serviceWorker.register("/sw.js",{scope:"/"})' }), warn);
    loadApp(writeApp('two', {}, { 'main.js': "navigator.serviceWorker.register( '/sw.js' );\nnavigator.serviceWorker.register(\n  `/sw.js`,\n  { scope: '/' },\n);" }), warn);
    expect(warnings.filter((w) => w.includes('service worker'))).toEqual([]);
    loadApp(writeApp('three', {}, { 'main.js': 'navigator.serviceWorker.register( "/worker.js")' }), warn);
    expect(warnings.filter((w) => w.includes('service worker'))).toHaveLength(1);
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
    return { root: dir, outDir: join(dir, 'out'), registryFile: join(dir, 'gen/registry.ts'), warn, info: (m: string) => infos.push(m) };
  }

  it('builds the registry, app assets, theme CSS, framework files, the admin section and the service worker', async () => {
    writeApp('alpha', {}, { 'main.js': 'console.log(1)' });
    writeApp('beta', { theme_color: '#445566' });
    mkdirSync(join(dir, 'out/admin'), { recursive: true });
    mkdirSync(join(dir, 'out/_hk'), { recursive: true });
    writeFileSync(join(dir, 'out/admin/stale.js'), 'x');
    const result = await buildInstance(instance(['alpha', './beta']));

    expect(result.apps.map((a) => a.id)).toEqual(['alpha', 'beta']);
    expect(infos).toEqual(['alpha: manifest manifest.webmanifest (no <link rel="manifest"> in index.html, default name)', 'beta: manifest manifest.webmanifest (no <link rel="manifest"> in index.html, default name)']);
    const registry = readFileSync(join(dir, 'gen/registry.ts'), 'utf8');
    expect(registry).toContain("import type { HousekeyAppEntry } from '@housekey/core';");
    expect(registry).toContain('"id": "alpha"');
    expect(registry).toContain(RUNTIME_PLACEHOLDER);

    const out = join(dir, 'out');
    const sw = readFileSync(join(out, 'sw.js'), 'utf8');
    expect(existsSync(join(out, 'apps/alpha/main.js'))).toBe(true);
    expect(existsSync(join(out, 'apps/alpha/index.html'))).toBe(false);
    expect(readFileSync(join(out, '_hk/theme/beta.css'), 'utf8')).toContain('--hk-accent: #445566');
    for (const file of ['_hk/hk.css', '_hk/icon.svg', '_hk/boot.js', '_hk/clear.js', '_hk/client.js', '_hk/offline.html', '_hk/offline.js', '_hk/setup.js', '_hk/signin.js', 'sw.js']) {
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
        '_hk/clear.js',
        '_hk/client.js',
        '_hk/hk.css',
        '_hk/icon.svg',
        '_hk/offline.html',
        '_hk/offline.js',
        '_hk/setup.js',
        '_hk/signin.js',
        '_hk/theme/alpha.css',
        '_hk/theme/beta.css',
      ].sort(),
    );
    expect(result.precache.some((u) => u.startsWith('admin/'))).toBe(false);
    for (const script of adminScripts) expect(sw).not.toContain(script);
    expect(sw).toContain('"_hk/offline.html"');
    expect(sw).not.toContain('__WB_MANIFEST');
    const hash = createHash('sha256').update(readFileSync(join(out, '_hk/theme/beta.css'))).digest('hex').slice(0, 32);
    expect(sw).toContain(JSON.stringify({ url: '_hk/theme/beta.css', revision: hash }));
    expect(warnings).toEqual(['modules were not checked: no src/worker.ts or src/server.ts']);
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
    writeApp('copy', { housekey: { id: 'alpha' } });
    await expect(buildInstance(instance(['alpha', 'copy']))).rejects.toThrow(/app id "alpha" is used by both/);
    await expect(buildInstance(instance(['alpha'], { modules: [] }))).rejects.toThrow(/unknown key "modules"/);
    await expect(buildInstance(instance(['nope']))).rejects.toThrow(/not found/);
  });

  it('stops when a module the instance loads has a platform import, before touching the static files', async () => {
    writeApp('alpha');
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'modules'));
    writeFileSync(join(dir, 'src/worker.ts'), "import { createWorker } from '@housekey/cloudflare';\nimport { lights } from '../modules/lights';\nexport default createWorker({ modules: [lights] });\n");
    writeFileSync(join(dir, 'modules/lights.ts'), "import { readFileSync } from 'node:fs';\nexport const lights = readFileSync('x');\n");
    await expect(buildInstance(instance(['alpha']))).rejects.toThrow('modules/lights.ts imports "node:fs"');
    expect(existsSync(join(dir, 'out'))).toBe(false);
  });

  it('stops when the installed Housekey packages have different versions', async () => {
    writeApp('alpha');
    const adapter = join(dir, 'node_modules/@housekey/cloudflare');
    mkdirSync(adapter, { recursive: true });
    writeFileSync(join(adapter, 'package.json'), JSON.stringify({ name: '@housekey/cloudflare', version: '0.0.1' }));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { '@housekey/cloudflare': '^0.0.1' }, workspaces: ['modules/*'] }));
    const nested = join(dir, 'modules/lights/node_modules/@housekey/testing');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(dir, 'modules/lights/package.json'), JSON.stringify({ name: 'lights' }));
    writeFileSync(join(nested, 'package.json'), JSON.stringify({ name: '@housekey/testing', version: '0.0.1' }));
    const failure = buildInstance({ ...instance(['alpha']), registryOnly: true });
    await expect(failure).rejects.toThrow(/@housekey\/build is (\S+), but these installed Housekey packages have another version:\n  @housekey\/cloudflare 0\.0\.1 in node_modules\/@housekey\/cloudflare\n  @housekey\/testing 0\.0\.1 in modules\/lights\/node_modules\/@housekey\/testing\n.*npm install @housekey\/cloudflare@\1\nWorkspaces should list @housekey packages as "\*"/);
  });

  it('stops when a module is made for another version of the core', async () => {
    writeApp('alpha');
    const own = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')).version as string;
    const write = (rel: string, data: unknown) => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), JSON.stringify(data));
    };
    write('package.json', { dependencies: { '@ext/mod': '1.0.0' }, workspaces: ['modules/*'] });
    write('node_modules/@housekey/core/package.json', { name: '@housekey/core', version: own });
    write('modules/notes/package.json', { name: 'notes', peerDependencies: { '@housekey/core': '*' } });
    write('node_modules/@ext/mod/package.json', { name: '@ext/mod', version: '1.0.0', peerDependencies: { '@housekey/core': `^${own}` } });
    await expect(buildInstance({ ...instance(['alpha']), registryOnly: true })).resolves.toBeDefined();
    write('node_modules/@ext/mod/package.json', { name: '@ext/mod', version: '1.0.0', peerDependencies: { '@housekey/core': '^0.0.1' } });
    await expect(buildInstance({ ...instance(['alpha']), registryOnly: true })).rejects.toThrow(
      `@ext/mod 1.0.0 supports @housekey/core ^0.0.1, but ${own} is installed: update it (npm install @ext/mod@latest) or remove it`,
    );
  });

  it('refuses an output folder that holds the instance or something else', async () => {
    writeApp('alpha');
    for (const out of [dir, join(dir, 'gen'), dirname(dir), join(dir, 'alpha')]) {
      await expect(buildInstance({ ...instance(['alpha']), outDir: out })).rejects.toThrow(/which the build would delete/);
    }
    mkdirSync(join(dir, 'other'));
    writeFileSync(join(dir, 'other/notes.txt'), 'keep me');
    await expect(buildInstance({ ...instance(['alpha']), outDir: join(dir, 'other') })).rejects.toThrow(/is not empty and doesn't look like an earlier build/);
    expect(readFileSync(join(dir, 'other/notes.txt'), 'utf8')).toBe('keep me');
    await buildInstance(instance(['alpha']));
    await expect(buildInstance(instance(['alpha']))).resolves.toBeDefined();
  });
});
