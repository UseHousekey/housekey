import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppRegistry } from '@housekey/core/internal';
import { buildInstance, loadApp, processPageTemplate, type TemplatePage } from '../src/index';
import { makePng } from './make-png';

let dir: string;
let warnings: string[];
const warn = (m: string) => warnings.push(m);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'housekey-template-test-'));
  warnings = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeFiles(folder: string, files: Record<string, string | Buffer>): Map<string, string> {
  const map = new Map<string, string>();
  for (const [rel, content] of Object.entries(files)) {
    const path = join(folder, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    map.set(rel, path);
  }
  return map;
}

function template(body: string, options: { page?: TemplatePage; head?: string; files?: Record<string, string | Buffer> } = {}) {
  const files = writeFiles(join(dir, 'files'), { 'logo.png': makePng(64, 64), 'site.css': 'body { color: red; }', ...options.files });
  const source = `<!doctype html>\n<html>\n<head>\n<meta charset="utf-8">\n<title>T</title>\n${options.head ?? ''}</head>\n<body>\n${body}\n</body>\n</html>\n`;
  return processPageTemplate(source, { page: options.page ?? 'join', id: 'demo', files, warn });
}

const JOIN = '<main><h1>Hi {{name}}</h1>\n{{join}}\n</main>';

describe('page templates', () => {
  it('keeps allowed markup, rewrites file paths to the app folder and drops the title, meta and comments', () => {
    const result = template(
      '<main class="card"><img src="logo.png" srcset="logo.png 1x, ./logo.png 2x" alt=""><!-- a {{join}} note --><h1 title="x">Hi {{name}}</h1>\n{{join}}\n<a href="more/page.html?x=1#top">More</a> <a href="https://example.com/">Site</a> <a href="#help">Help</a> <a href="/">Home</a></main>',
      { head: '<meta name="viewport" content="width=device-width">\n<link rel="stylesheet" href="site.css">\n' },
    );
    expect(result.head).toBe('<link rel="stylesheet" href="/apps/demo/site.css">\n');
    expect(result.body).toBe(
      '<body>\n<main class="card"><img src="/apps/demo/logo.png" srcset="/apps/demo/logo.png 1x, /apps/demo/logo.png 2x" alt=""><h1 title="x">Hi {{name}}</h1>\n{{join}}\n<a href="/apps/demo/more/page.html?x=1#top" rel="noopener noreferrer" referrerpolicy="no-referrer">More</a> <a href="https://example.com/" rel="noopener noreferrer" referrerpolicy="no-referrer">Site</a> <a href="#help" rel="noopener noreferrer" referrerpolicy="no-referrer">Help</a> <a href="/" rel="noopener noreferrer" referrerpolicy="no-referrer">Home</a></main>\n\n\n</body>',
    );
    expect(result.styleHashes).toEqual([]);
  });

  it('hashes style elements for the page policy', () => {
    const css = '\nh1 { color: green; }\n';
    const result = template(JOIN, { head: `<style>${css}</style>\n` });
    expect(result.styleHashes).toEqual([`'sha256-${createHash('sha256').update(css).digest('base64')}'`]);
    expect(result.head).toBe(`<style>${css}</style>\n`);
  });

  it.each([
    ['<script>alert(1)</script>', /<script> is not allowed: scripts never run/],
    ['<svg><script>alert(1)</script></svg>', /<svg> is not allowed: inline SVG/],
    ['<img src="logo.png" onerror="alert(1)">', /<img onerror>: event handler attributes are not allowed/],
    ['<div OnClick="alert(1)">x</div>', /<div onclick>: event handler attributes/],
    ['<a href="javascript:alert(1)">x</a>', /javascript: links are not allowed/],
    ['<a href="  JaVaScRiPt:alert(1)">x</a>', /javascript: links are not allowed/],
    ['<a href="&#106;avascript&colon;alert(1)">x</a>', /javascript: links are not allowed/],
    ['<a href="java\tscript:alert(1)">x</a>', /javascript: links are not allowed/],
    ['<a href="vbscript:x">x</a>', /vbscript: links are not allowed/],
    ['<a href="data:text/html,x">x</a>', /data: links are not allowed/],
    ['<img src="data:image/png;base64,AAAA">', /must be a file in the app folder, not a URL/],
    ['<img src="https://example.com/x.png">', /must be a file in the app folder, not a URL/],
    ['<img src="//example.com/x.png">', /must be a file in the app folder, not a URL/],
    ['<img src="missing.png">', /file missing.png not found/],
    ['<img src="../outside.png">', /must stay inside the app folder/],
    ['<form action="/x"></form>', /<form> is not allowed: the framework renders the only form/],
    ['<button>x</button>', /<button> is not allowed/],
    ['<input name="x">', /<input> is not allowed/],
    ['<iframe src="logo.png"></iframe>', /<iframe> is not allowed/],
    ['<object data="logo.png"></object>', /<object> is not allowed/],
    ['<embed src="logo.png">', /<embed> is not allowed/],
    ['<template><p>x</p></template>', /<template> is not allowed/],
    ['<noscript><p>x</p></noscript>', /<noscript> is not allowed/],
    ['<video src="logo.png"></video>', /<video> is not allowed/],
    ['<marquee>x</marquee>', /<marquee> is not allowed in join.html/],
    ['<a href="/\\evil.example">x</a>', /write the full address with https:/],
    ['<a href="\\\\evil.example">x</a>', /write the full address with https:/],
    ['<img src="/logo.png">', /\/logo.png is the site root; write logo.png or \/apps\/demo\/logo.png/],
    ['<style>h1 { background: url(logo.png) }</style>', /in a <style> element write url\(\/apps\/demo\/logo.png\), or move the rule to a linked stylesheet/],
    ['<style>h1 { background: url("https://x/y.png") }</style>', /https:\/\/x\/y.png is blocked on this page; put the file in the app folder/],
    ['<style>h1 { background: url(data:image/png;base64,AAAA) }</style>', /is blocked on this page/],
    ['<style>@import "other.css";</style>', /in a <style> element write url\(\/apps\/demo\/other.css\)/],
    ['<style>h1 { background: url(/apps/demo/missing.png) }</style>', /file missing.png not found/],
    ['<p style="color:red">x</p>', /<p style>: style attributes are not allowed/],
    ['<p class="hk-notice">x</p>', /hk- names are reserved/],
    ['<p id="hk-join">x</p>', /hk- names are reserved/],
    ['<p data-x="{{name}}">x</p>', /placeholders are only allowed in text/],
    ['<p>{{nmae}}</p>', /unknown placeholder \{\{nmae\}\}; join.html knows \{\{name\}\} and \{\{join\}\}/],
    ['<style>.hk-notice { display: none }</style>', /<style>: selectors with hk- names are reserved/],
  ])('rejects %s', (markup, message) => {
    expect(() => template(`${JOIN}\n${markup}`)).toThrow(message);
    expect(() => template(`${JOIN}\n${markup}`)).toThrow(/^join.html: /);
  });

  it.each([
    ['<base href="https://example.com/">', /<base> is not allowed/],
    ['<meta http-equiv="refresh" content="0;url=https://example.com/">', /<meta http-equiv> is not allowed: it could refresh or redirect/],
    ['<meta name="referrer" content="unsafe-url">', /only <meta charset> and <meta name="viewport"> are allowed/],
    ['<link rel="stylesheet" href="https://example.com/x.css">', /must be a file in the app folder, not a URL/],
    ['<link rel="stylesheet" href="/other/site.css">', /\/other\/site.css is the site root; write other\/site.css or \/apps\/demo\/other\/site.css/],
    ['<link rel="preload" href="site.css">', /only <link rel="stylesheet" href="…">/],
    ['<link rel="stylesheet" href="hk.css">', /selectors with hk- names are reserved/],
  ])('rejects %s in the head', (markup, message) => {
    expect(() => template(JOIN, { head: `${markup}\n`, files: { 'hk.css': '#hk-join { display: none }' } })).toThrow(message);
  });

  it('stamps every link so no page it opens learns the invite link or can reach back', () => {
    const result = template(`${JOIN}\n<a href="help.html">a</a><a href="/">b</a><a href="https://example.com/" rel="opener" target="_blank">c</a><a href="#x" rel="nofollow">d</a>`);
    const links = [...result.body.matchAll(/<a [^>]*>/g)].map((m) => m[0]);
    expect(links).toEqual([
      '<a href="/apps/demo/help.html" rel="noopener noreferrer" referrerpolicy="no-referrer">',
      '<a href="/" rel="noopener noreferrer" referrerpolicy="no-referrer">',
      '<a href="https://example.com/" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">',
      '<a href="#x" rel="noopener noreferrer" referrerpolicy="no-referrer">',
    ]);
  });

  it('accepts url() to app files in a style element, and only warns about external URLs in a linked stylesheet', () => {
    const result = template(JOIN, { head: '<style>h1 { background: url(/apps/demo/logo.png) url(#clip) }</style>\n<link rel="stylesheet" href="fonts.css">\n', files: { 'fonts.css': '@import "https://fonts.example/a.css";\nbody { background: url(logo.png); }' } });
    expect(result.styleHashes).toHaveLength(1);
    expect(warnings).toEqual(['fonts.css: https://fonts.example/a.css is blocked on the join page; put the file in the app folder']);
  });

  it('reports a rejected element without a misleading placeholder error, and rejects a hidden body', () => {
    expect(() => template('<dialog><div>{{join}}</div></dialog>')).toThrow(/^join.html: <dialog> is not allowed in join.html$/);
    expect(() => processPageTemplate('<body hidden><main>Hi</main></body>', { page: 'welcome', id: 'demo', files: new Map() })).toThrow(/<body hidden> would hide the whole page/);
  });

  it('accepts a stylesheet given with the app path and a style element setting framework colours', () => {
    const result = template(JOIN, { head: '<link rel="stylesheet" href="/apps/demo/site.css">\n<style>:root { --hk-accent: #123456; }</style>\n' });
    expect(result.head).toContain('<link rel="stylesheet" href="/apps/demo/site.css">');
    expect(result.styleHashes).toHaveLength(1);
  });

  it('needs {{join}} exactly once, in a block that can hold a form', () => {
    expect(() => template('<main><h1>Hi</h1></main>')).toThrow(/\{\{join\}\} must appear exactly once.*\(found 0\)/);
    expect(() => template('<main>{{join}}</main><div>{{join}}</div>')).toThrow(/\(found 2\)/);
    expect(() => template('<main>{{join}}{{join}}</main>')).toThrow(/\(found 2\)/);
    expect(() => template('<main><!-- {{join}} --></main>')).toThrow(/\(found 0\)/);
    expect(() => template('<p>Tap {{join}}</p>')).toThrow(/must stand directly in a block such as <div>, <main> or <section>, not in <p>/);
    expect(() => template('<a href="#x"><div>{{join}}</div></a>')).toThrow(/cannot stand inside <a>/);
    expect(() => template('<details><div>{{join}}</div></details>')).toThrow(/cannot stand inside <details>/);
    expect(() => template('<div hidden><div>{{join}}</div></div>')).toThrow(/cannot stand inside a hidden element/);
    expect(() => template('<main>{{join}}</main><div>{{jo<!-- -->in}}</div>')).toThrow(/write each placeholder in one piece/);
    expect(template('<div>{{join}}</div>').body).toBe('<body>\n<div>{{join}}</div>\n\n\n</body>');
  });

  it('knows only {{pair}} and {{admin}} on the welcome page, each at most once and optional', () => {
    expect(template('<main><h1>The Smith family app</h1></main>', { page: 'welcome' }).body).toContain('The Smith family app');
    expect(template('<main>{{pair}}</main>', { page: 'welcome' }).body).toContain('{{pair}}');
    expect(() => template('<main>{{pair}}</main><div>{{pair}}</div>', { page: 'welcome' })).toThrow(/^welcome.html: \{\{pair\}\} may appear at most once \(found 2\)/);
    expect(() => template('<main>Hi {{name}}</main>', { page: 'welcome' })).toThrow(/unknown placeholder \{\{name\}\}; welcome.html knows \{\{pair\}\} and \{\{admin\}\}/);
    expect(() => template('<main>{{join}}</main>', { page: 'welcome' })).toThrow(/unknown placeholder \{\{join\}\}/);
    expect(template('<main>{{pair}}</main><footer>{{admin}}</footer>', { page: 'welcome' }).body).toContain('<footer>{{admin}}</footer>');
    expect(() => template('<main>{{admin}}</main><div>{{admin}}</div>', { page: 'welcome' })).toThrow(/^welcome.html: \{\{admin\}\} may appear at most once \(found 2\)/);
    expect(() => template('<main><p>{{admin}}</p></main>', { page: 'welcome' })).toThrow(/\{\{admin\}\} must stand directly in a block/);
    expect(() => template('<main>{{admin}}{{join}}</main>')).toThrow(/unknown placeholder \{\{admin\}\}/);
    expect(() => template('<main><script>x</script></main>', { page: 'welcome' })).toThrow(/^welcome.html: <script> is not allowed/);
  });

  it('serialises from the checked tree, so text that looks like markup stays text', () => {
    const result = template('<main><p>&lt;script&gt;alert(1)&lt;/script&gt;</p>{{join}}</main>');
    expect(result.body).toContain('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
    expect(result.body).not.toContain('<script>');
  });
});

function writeApp(name: string, housekey: Record<string, unknown> = {}, files: Record<string, string | Buffer> = {}): string {
  const folder = join(dir, name);
  writeFiles(folder, {
    'manifest.webmanifest': JSON.stringify({
      name: `App ${name}`,
      icons: [{ src: 'icon.png' }],
      theme_color: '#112233',
      background_color: '#ffffff',
      housekey: { id: name, ...housekey },
    }),
    'index.html': '<!doctype html>\n<html>\n<head>\n<meta charset="utf-8">\n<title>T</title>\n</head>\n<body></body>\n</html>\n',
    'icon.png': makePng(512, 512),
    ...files,
  });
  return folder;
}

describe('join and welcome options in the "housekey" member', () => {
  it('reads texts, images and the preview flag', () => {
    const app = loadApp(
      writeApp('alpha', {
        join: { text: { en: 'Welcome, {name}!', nl: 'Welkom, {name}!' }, image: 'img/logo.png' },
        welcome: { text: 'The Smith family app.' },
        previewName: true,
      }, { 'img/logo.png': makePng(300, 100) }),
      warn,
    ).entry;
    expect(app.join).toEqual({ text: { en: 'Welcome, {name}!', nl: 'Welkom, {name}!' }, image: { src: 'img/logo.png', width: 300, height: 100 } });
    expect(app.welcome).toEqual({ text: 'The Smith family app.' });
    expect(app.previewName).toBe(true);
    expect(warnings).toEqual([]);
  });

  it('marks the boot script when the app offers installing itself, and refuses other values', () => {
    const own = loadApp(writeApp('alpha', { install: 'own' }), warn).entry;
    expect(own.document).toContain(`<script src="/_hk/boot.js" data-app="alpha" data-version="${own.version}" data-install="own"></script>`);
    const plain = loadApp(writeApp('beta'), warn).entry;
    expect(plain.document).not.toContain('data-install');
    expect(() => loadApp(writeApp('gamma', { install: true }), warn)).toThrow(/"housekey.install" must be "own"/);
  });

  it('leaves everything out when nothing is set', () => {
    const app = loadApp(writeApp('alpha', { previewName: false }), warn).entry;
    expect(app.join).toBeUndefined();
    expect(app.welcome).toBeUndefined();
    expect(app.previewName).toBeUndefined();
  });

  it('keeps join.showName only when it is false', () => {
    expect(loadApp(writeApp('alpha', { join: { showName: false } }), warn).entry.join).toEqual({ showName: false });
    expect(loadApp(writeApp('beta', { join: { showName: true } }), warn).entry.join).toEqual({});
  });

  it('opts in to the welcome page look with an empty object', () => {
    expect(loadApp(writeApp('alpha', { welcome: {} }), warn).entry.welcome).toEqual({});
  });

  it.each([
    [{ join: 'Hi' }, /"housekey.join" must be an object/],
    [{ join: { greeting: 'Hi' } }, /unknown key "housekey.join.greeting" \(allowed: text, image, showName\)/],
    [{ join: { showName: 'no' } }, /"housekey.join.showName" must be true or false/],
    [{ welcome: { showName: false } }, /unknown key "housekey.welcome.showName" \(allowed: text, image\)/],
    [{ join: { text: '' } }, /"housekey.join.text" must be a non-empty string/],
    [{ join: { text: 42 } }, /"housekey.join.text" must be a text or an object of texts per language/],
    [{ join: { text: { nl: 'Hoi {name}' } } }, /"housekey.join.text" needs an "en" text/],
    [{ join: { text: { en: 'Hi', fr: 'Salut' } } }, /"housekey.join.text.fr": unknown language \(Housekey speaks en, nl\)/],
    [{ join: { text: 'Hi {naam}' } }, /"housekey.join.text": the only braces allowed are those of \{name\}, written exactly like that$/],
    [{ join: { text: 'Hi {{name}}' } }, /in the manifest the placeholder is \{name\}, \{\{name\}\} is for join.html/],
    [{ join: { text: 'Hi { name }' } }, /"housekey.join.text": the only braces allowed are those of \{name\}/],
    [{ join: { text: { en: 'Hi {name}', nl: 'Hoi {first name}' } } }, /"housekey.join.text.nl": the only braces allowed are those of \{name\}/],
    [{ welcome: { text: 'Our {family} app' } }, /"housekey.welcome.text": braces are not allowed; the welcome page is for visitors/],
    [{ join: { text: 'x'.repeat(201) } }, /"housekey.join.text" is longer than 200 characters/],
    [{ welcome: { text: 'Hi {name}' } }, /"housekey.welcome.text": braces are not allowed; the welcome page is for visitors/],
    [{ join: { image: 'missing.png' } }, /"housekey.join.image": file missing.png not found/],
    [{ join: { image: 'https://example.com/logo.png' } }, /"housekey.join.image" must be a path inside the app folder, not a URL/],
    [{ join: { image: 'tiny.png' } }, /"housekey.join.image": tiny.png must be 64 to 4096 px wide and high \(is 300x40\)/],
    [{ join: { image: 'fake.png' } }, /"housekey.join.image": fake.png is not a PNG/],
    [{ join: { image: 'icon.svg' } }, /"housekey.join.image": icon.svg is not a PNG/],
    [{ previewName: 'yes' }, /"housekey.previewName" must be true or false/],
  ])('rejects %j', (housekey, message) => {
    const files = { 'tiny.png': makePng(300, 40), 'fake.png': 'not a png', 'icon.svg': '<svg/>' };
    expect(() => loadApp(writeApp('alpha', housekey, files), warn)).toThrow(message);
  });

  it('reads join.html and welcome.html into the registry entry, and says what a template hides', () => {
    const folder = writeApp('alpha', { join: { text: 'Hi {name}', image: 'icon.png' }, welcome: { text: 'Hello' } }, {
      'join.html': `<!doctype html><body>${JOIN}</body>`,
      'welcome.html': '<!doctype html><body><main>Welcome</main></body>',
    });
    const app = loadApp(folder, warn).entry;
    expect(app.join?.template?.body).toBe('<body><main><h1>Hi {{name}}</h1>\n{{join}}\n</main></body>');
    expect(app.join?.text).toBe('Hi {name}');
    expect(app.welcome?.template?.body).toBe('<body><main>Welcome</main></body>');
    expect(warnings).toEqual([
      'alpha: "housekey.join.image" is not shown, because join.html replaces the page',
      'alpha: "housekey.welcome.text" is not shown, because welcome.html replaces the page',
    ]);
    expect(() => new AppRegistry([app])).not.toThrow();
  });

  it('names the app folder and the file when a template is rejected', () => {
    const folder = writeApp('alpha', {}, { 'join.html': '<main>{{join}}<script>alert(1)</script></main>' });
    expect(() => loadApp(folder, warn)).toThrow(expect.objectContaining({ message: expect.stringMatching(/: join.html: <script> is not allowed/) }));
    expect(() => loadApp(folder, warn)).toThrow(expect.objectContaining({ message: expect.stringContaining(`${folder}: join.html: `) }));
  });

  it('does not publish the templates as app files', async () => {
    writeApp('alpha', {}, {
      'join.html': `<body>${JOIN}</body>`,
      'welcome.html': '<body><main>Hi</main></body>',
      'sub/join.html': '<p>a plain file in a subfolder</p>',
    });
    writeFileSync(join(dir, 'housekey.apps.json'), JSON.stringify({ apps: ['alpha'] }));
    await buildInstance({ root: dir, outDir: join(dir, 'out'), registryFile: join(dir, 'gen/registry.ts'), warn, info: () => {} });
    expect(existsSync(join(dir, 'out/apps/alpha/icon.png'))).toBe(true);
    expect(existsSync(join(dir, 'out/apps/alpha/join.html'))).toBe(false);
    expect(existsSync(join(dir, 'out/apps/alpha/welcome.html'))).toBe(false);
    expect(existsSync(join(dir, 'out/apps/alpha/sub/join.html'))).toBe(true);
  });
});
