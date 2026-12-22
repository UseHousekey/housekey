import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { HousekeyPageTemplate } from '@housekey/core';
import { parse, serializeOuter, type DefaultTreeAdapterTypes } from 'parse5';
import { resolveAppPath } from './app-manifest.js';
import { BuildError, type Warn } from './errors.js';

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;
type TextNode = DefaultTreeAdapterTypes.TextNode;

/** The page templates an app folder may hold; they are never published as plain files. */
export const PAGE_TEMPLATES = { join: 'join.html', welcome: 'welcome.html' } as const;
export type TemplatePage = keyof typeof PAGE_TEMPLATES;

const HTML_NS = 'http://www.w3.org/1999/xhtml';

/** Why the usual suspects are refused, so the error says more than "not allowed". */
const FORBIDDEN: Record<string, string> = {
  script: 'scripts never run on this page',
  noscript: 'scripts never run on this page',
  template: 'scripts never run on this page, so a <template> would stay empty',
  form: 'the framework renders the only form; put {{join}} or {{pair}} where it goes',
  input: 'the framework renders the only form; put {{join}} or {{pair}} where it goes',
  button: 'the framework renders the only form; put {{join}} or {{pair}} where it goes',
  select: 'the framework renders the only form',
  textarea: 'the framework renders the only form',
  label: 'the framework renders the only form',
  iframe: 'the page cannot embed other pages',
  frame: 'the page cannot embed other pages',
  frameset: 'the page cannot embed other pages',
  object: 'the page cannot embed plugins or other pages',
  embed: 'the page cannot embed plugins or other pages',
  applet: 'the page cannot embed plugins',
  base: 'the framework resolves the template\'s paths itself',
  svg: 'inline SVG can carry scripts and links; use <img src="logo.svg"> instead',
  math: 'MathML is not supported here',
  video: 'video and audio are not supported here',
  audio: 'video and audio are not supported here',
  canvas: 'scripts never run on this page',
};

const ALLOWED_ELEMENTS = new Set([
  'html', 'head', 'body', 'title', 'meta', 'link', 'style',
  'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote', 'br', 'caption', 'cite', 'code', 'col',
  'colgroup', 'dd', 'del', 'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3',
  'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'nav', 'ol', 'p', 'picture',
  'pre', 'q', 's', 'samp', 'section', 'small', 'source', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td',
  'tfoot', 'th', 'thead', 'time', 'tr', 'u', 'ul', 'var', 'wbr',
]);

const GLOBAL_ATTRIBUTES = new Set(['id', 'class', 'title', 'lang', 'dir', 'hidden', 'role', 'translate']);
const ELEMENT_ATTRIBUTES: Record<string, string[]> = {
  a: ['href', 'rel', 'target', 'hreflang'],
  img: ['src', 'srcset', 'sizes', 'alt', 'width', 'height', 'loading', 'decoding'],
  source: ['srcset', 'sizes', 'media', 'type', 'width', 'height'],
  link: ['rel', 'href', 'media', 'type'],
  style: ['media'],
  meta: ['charset', 'name', 'content'],
  td: ['colspan', 'rowspan', 'headers', 'abbr'],
  th: ['colspan', 'rowspan', 'headers', 'scope', 'abbr'],
  col: ['span'],
  colgroup: ['span'],
  ol: ['start', 'reversed', 'type'],
  li: ['value'],
  time: ['datetime'],
  del: ['datetime'],
  ins: ['datetime'],
  details: ['open'],
};
const LINK_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);

/** Where `{{join}}`, `{{pair}}` and `{{admin}}` may stand: directly in a block that can hold a form. */
const SLOT_PARENTS = new Set(['body', 'div', 'main', 'section', 'article', 'aside', 'header', 'footer', 'nav', 'li', 'td', 'th', 'dd', 'figure', 'blockquote']);
/** Ancestors that would break the form or hide it. */
const SLOT_BLOCKERS = new Set(['a', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'details', 'summary', 'pre', 'table']);
/** Framework class names and ids that templates may not use or style. */
const RESERVED_NAME = /^hk-/i;
const RESERVED_SELECTOR = /[.#]hk-/i;
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const CSS_REFERENCE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]*))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi;

/** The targets of `url(…)` and `@import` in CSS text, without the cases that load nothing (fragments, empty). */
function cssReferences(css: string): string[] {
  return [...css.matchAll(CSS_REFERENCE)].map((m) => (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').trim()).filter((t) => t && !t.startsWith('#'));
}

export interface TemplateOptions {
  page: TemplatePage;
  /** The app id; rewritten URLs point to `/apps/<id>/`. */
  id: string;
  /** The folder's published files: relative path → absolute path. */
  files: ReadonlyMap<string, string>;
  /** Problems that don't stop the build, such as external URLs in a linked stylesheet. */
  warn?: Warn;
}

function attr(el: Element, name: string): string | undefined {
  return el.attrs.find((a) => a.name === name)?.value;
}

function isElement(node: Node): node is Element {
  return 'tagName' in node;
}

function children(node: Node): Node[] {
  return 'childNodes' in node ? node.childNodes : [];
}

function textOf(el: Element): string {
  return el.childNodes.map((n) => ('value' in n && n.nodeName === '#text' ? (n as TextNode).value : '')).join('');
}

/** Browsers drop ASCII tabs and newlines anywhere in a URL and trim spaces and control characters around it. */
function urlForScheme(value: string): string {
  return value.replace(/[\t\n\r]/g, '').replace(/^[\u0000- ]+|[\u0000- ]+$/g, '');
}

function schemeOf(value: string): string | null {
  return /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(urlForScheme(value))?.[1]?.toLowerCase() ?? null;
}

function appFileUrl(id: string, path: string): string {
  return `/apps/${id}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * Checks an app's `join.html` or `welcome.html` and turns it into what the framework serves. The
 * template is parsed with parse5 and serialised again from the checked tree, so the page holds
 * exactly what was checked. Only a fixed set of elements and attributes is allowed (no scripts,
 * event handlers, forms, frames, plugins, inline SVG or style attributes); images and stylesheets
 * must be files of the app folder and are rewritten to `/apps/<id>/…`; links may also point to
 * http(s), mailto and tel addresses. `{{name}}` (join page) is allowed in text; `{{join}}` must stand
 * exactly once, and `{{pair}}` and `{{admin}}` (welcome page) at most once each, directly in a block
 * such as a `<div>`.
 */
export function processPageTemplate(source: string, options: TemplateOptions): HousekeyPageTemplate {
  const file = PAGE_TEMPLATES[options.page];
  const problems: string[] = [];
  const fail = (message: string) => problems.push(message);
  const html = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const document = parse(html);
  const root = document.childNodes.find((n): n is Element => isElement(n) && n.tagName === 'html');
  const head = root?.childNodes.find((n): n is Element => isElement(n) && n.tagName === 'head');
  const body = root?.childNodes.find((n): n is Element => isElement(n) && n.tagName === 'body');
  if (!root || !head || !body) throw new BuildError(`${file}: not an HTML document`);

  const allowedSlots = options.page === 'join' ? ['name', 'join'] : ['pair', 'admin'];
  const slots: { name: string; node: TextNode }[] = [];
  const styleHashes: string[] = [];
  const removals: DefaultTreeAdapterTypes.ChildNode[] = [];

  const resource = (el: Element, name: string, value: string): string | null => {
    const where = `<${el.tagName} ${name}="${value}">`;
    if (schemeOf(value) !== null || value.trim().startsWith('//')) {
      fail(`${where}: must be a file in the app folder, not a URL`);
      return null;
    }
    const prefix = `/apps/${options.id}/`;
    const trimmed = value.trim();
    if (trimmed.startsWith('/') && !trimmed.startsWith(prefix)) {
      fail(`${where}: ${trimmed} is the site root; write ${trimmed.slice(1)} or ${prefix}${trimmed.slice(1)}`);
      return null;
    }
    const ref = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : value;
    const resolved = resolveAppPath(ref, '');
    if ('error' in resolved) {
      fail(`${where} ${resolved.error}`);
      return null;
    }
    if (!options.files.has(resolved.path) || Object.values(PAGE_TEMPLATES).includes(resolved.path as never)) {
      fail(`${where}: file ${resolved.path} not found in the app folder (paths are case-sensitive)`);
      return null;
    }
    return resolved.path;
  };

  const checkLink = (el: Element, value: string): string | null => {
    const scheme = schemeOf(value);
    if (scheme !== null) {
      if (!LINK_SCHEMES.has(scheme)) fail(`<a href="${value}">: ${scheme}: links are not allowed (only http, https, mailto and tel)`);
      return null;
    }
    const trimmed = value.trim();
    // Browsers read a backslash as a slash, so "/\host" is another site.
    if (trimmed.startsWith('//') || trimmed.includes('\\')) {
      fail(`<a href="${value}">: write the full address with https:`);
      return null;
    }
    if (trimmed.startsWith('#')) return null;
    // Root-absolute links are navigations within this site; relative ones point into the app folder.
    if (trimmed.startsWith('/')) return null;
    const resolved = resolveAppPath(trimmed, '', { allowQuery: true });
    if ('error' in resolved) {
      fail(`<a href="${value}"> ${resolved.error}`);
      return null;
    }
    const cut = trimmed.search(/[?#]/);
    return appFileUrl(options.id, resolved.path) + (cut >= 0 ? trimmed.slice(cut) : '');
  };

  const isExternal = (target: string) => schemeOf(target) !== null || target.startsWith('//');

  const checkStylesheet = (path: string, label: string) => {
    const abs = options.files.get(path);
    if (!abs) return;
    const css = readFileSync(abs, 'utf8');
    if (RESERVED_SELECTOR.test(css)) fail(`${label}: selectors with hk- names are reserved for the framework's blocks`);
    for (const target of cssReferences(css)) {
      if (isExternal(target)) options.warn?.(`${path}: ${target} is blocked on the ${options.page} page; put the file in the app folder`);
    }
  };

  /** CSS in a `<style>` element resolves against the page URL, not the app folder, so only full app paths work. */
  const checkInlineCss = (css: string) => {
    const prefix = `/apps/${options.id}/`;
    for (const target of cssReferences(css)) {
      if (isExternal(target)) {
        fail(`<style>: ${target} is blocked on this page; put the file in the app folder`);
      } else if (!target.startsWith(prefix)) {
        fail(`<style>: ${target}: in a <style> element write url(${prefix}${target.replace(/^\.?\//, '')}), or move the rule to a linked stylesheet, where relative paths work`);
      } else {
        const resolved = resolveAppPath(target.slice(prefix.length), '', { allowQuery: true });
        if ('error' in resolved) fail(`<style>: ${target} ${resolved.error}`);
        else if (!options.files.has(resolved.path)) fail(`<style>: ${target}: file ${resolved.path} not found in the app folder (paths are case-sensitive)`);
      }
    }
  };

  const visit = (node: Node, ancestors: Element[]) => {
    if (node.nodeName === '#comment') {
      removals.push(node as DefaultTreeAdapterTypes.ChildNode);
      return;
    }
    if (node.nodeName === '#text') {
      for (const match of (node as TextNode).value.matchAll(PLACEHOLDER)) {
        const name = match[1]!;
        const parent = ancestors[ancestors.length - 1];
        if (!allowedSlots.includes(name)) {
          fail(`unknown placeholder {{${name}}}; ${file} knows ${allowedSlots.map((s) => `{{${s}}}`).join(' and ')}`);
        } else if (parent?.tagName === 'style' || parent?.tagName === 'title') {
          if (parent.tagName === 'style') fail(`{{${name}}} cannot stand in a <style> element`);
        } else {
          slots.push({ name, node: node as TextNode });
        }
      }
      return;
    }
    if (!isElement(node)) return;
    const el = node;
    const tag = el.tagName;
    if (el.namespaceURI !== HTML_NS) {
      fail(`<${tag}> is not allowed: ${FORBIDDEN.svg}`);
      return;
    }
    if (FORBIDDEN[tag]) {
      fail(`<${tag}> is not allowed: ${FORBIDDEN[tag]}`);
      return;
    }
    if (!ALLOWED_ELEMENTS.has(tag)) {
      fail(`<${tag}> is not allowed in ${file}`);
      return;
    }
    if (tag === 'title') {
      removals.push(el);
      return;
    }
    if (tag === 'meta') {
      if (attr(el, 'http-equiv') !== undefined) fail('<meta http-equiv> is not allowed: it could refresh or redirect the page');
      else if (attr(el, 'charset') === undefined && attr(el, 'name')?.toLowerCase() !== 'viewport') fail('only <meta charset> and <meta name="viewport"> are allowed, and the framework sets both');
      else removals.push(el);
      return;
    }
    const allowed = ELEMENT_ATTRIBUTES[tag] ?? [];
    for (const a of el.attrs) {
      const name = a.name.toLowerCase();
      if (name.startsWith('on')) fail(`<${tag} ${name}>: event handler attributes are not allowed (scripts never run on this page)`);
      else if (name === 'style') fail(`<${tag} style>: style attributes are not allowed; use a class and a stylesheet or <style> element`);
      else if (!GLOBAL_ATTRIBUTES.has(name) && !allowed.includes(name) && !/^(aria|data)-[a-z0-9-]+$/.test(name)) fail(`<${tag} ${name}> is not allowed`);
      else if (a.value.includes('{{')) fail(`<${tag} ${name}="${a.value}">: placeholders are only allowed in text`);
      else if ((name === 'class' && a.value.split(/\s+/).some((c) => RESERVED_NAME.test(c))) || (name === 'id' && RESERVED_NAME.test(a.value))) {
        fail(`<${tag} ${name}="${a.value}">: hk- names are reserved for the framework's blocks`);
      }
    }
    if (tag === 'link') {
      const rels = (attr(el, 'rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const href = attr(el, 'href');
      if (rels.length !== 1 || rels[0] !== 'stylesheet' || href === undefined) {
        fail(`<link rel="${attr(el, 'rel') ?? ''}"> is not allowed; only <link rel="stylesheet" href="…"> to a file in the app folder`);
      } else {
        const path = resource(el, 'href', href);
        if (path) {
          checkStylesheet(path, `<link href="${href}">`);
          el.attrs.find((a) => a.name === 'href')!.value = appFileUrl(options.id, path);
        }
      }
    }
    if (tag === 'style') {
      const css = textOf(el);
      if (RESERVED_SELECTOR.test(css)) fail('<style>: selectors with hk- names are reserved for the framework\'s blocks');
      checkInlineCss(css);
      styleHashes.push(`'sha256-${createHash('sha256').update(css, 'utf8').digest('base64')}'`);
    }
    if (tag === 'img') {
      const src = attr(el, 'src');
      if (src === undefined) fail('<img> needs a src');
      else {
        const path = resource(el, 'src', src);
        if (path) el.attrs.find((a) => a.name === 'src')!.value = appFileUrl(options.id, path);
      }
    }
    if (tag === 'img' || tag === 'source') {
      const srcset = el.attrs.find((a) => a.name === 'srcset');
      if (srcset) {
        const candidates = srcset.value.split(',').map((c) => c.trim()).filter(Boolean);
        const rewritten = candidates.map((candidate) => {
          const [url = '', ...descriptor] = candidate.split(/\s+/);
          const path = resource(el, 'srcset', url);
          return path ? [appFileUrl(options.id, path), ...descriptor].join(' ') : candidate;
        });
        srcset.value = rewritten.join(', ');
      }
    }
    if (tag === 'a') {
      const href = el.attrs.find((a) => a.name === 'href');
      if (href) {
        const rewritten = checkLink(el, href.value);
        if (rewritten !== null) href.value = rewritten;
      }
      // No page a template links to, on this site or another, may learn the invite link or reach back.
      el.attrs = el.attrs.filter((a) => a.name !== 'rel');
      el.attrs.push({ name: 'rel', value: 'noopener noreferrer' }, { name: 'referrerpolicy', value: 'no-referrer' });
    }
    for (const child of children(el)) visit(child, [...ancestors, el]);
  };
  visit(root, []);

  if (attr(body, 'hidden') !== undefined) fail('<body hidden> would hide the whole page, the framework\'s blocks included');
  // A rejected element is not visited, so a placeholder inside it would be counted as missing.
  if (problems.length === 0) {
    for (const name of options.page === 'join' ? ['join'] : ['pair', 'admin']) {
      const found = slots.filter((s) => s.name === name);
      if (options.page === 'join' && found.length !== 1) fail(`{{join}} must appear exactly once, where the framework puts the Join button (found ${found.length})`);
      if (options.page === 'welcome' && found.length > 1) fail(`{{${name}}} may appear at most once (found ${found.length})`);
    }
    for (const slot of slots) {
      if (slot.name === 'name') continue;
      const chain: Element[] = [];
      for (let p: ParentNode | null = slot.node.parentNode; p && isElement(p); p = p.parentNode) chain.push(p);
      const parent = chain[0];
      if (!parent || !SLOT_PARENTS.has(parent.tagName)) {
        fail(`{{${slot.name}}} must stand directly in a block such as <div>, <main> or <section>, not in <${parent?.tagName ?? 'head'}>`);
      } else if (chain.some((el) => SLOT_BLOCKERS.has(el.tagName))) {
        fail(`{{${slot.name}}} cannot stand inside <${chain.find((el) => SLOT_BLOCKERS.has(el.tagName))!.tagName}>`);
      } else if (chain.some((el) => attr(el, 'hidden') !== undefined)) {
        fail(`{{${slot.name}}} cannot stand inside a hidden element`);
      }
    }
  }
  if (problems.length > 0) throw new BuildError(`${file}: ${[...new Set(problems)].join('; ')}`);

  for (const node of removals) {
    const parent = node.parentNode;
    if (parent) parent.childNodes.splice(parent.childNodes.indexOf(node), 1);
  }
  const headOut = head.childNodes
    .filter((n) => isElement(n))
    .map((n) => serializeOuter(n))
    .join('\n');
  const bodyOut = serializeOuter(body);
  // Removing comments joins neighbouring text, so the placeholders are counted again in the output.
  const outSlots = [...bodyOut.matchAll(PLACEHOLDER)].map((m) => m[1]!);
  if (outSlots.length !== slots.length || outSlots.some((s) => !allowedSlots.includes(s)) || headOut.includes('{{')) {
    throw new BuildError(`${file}: write each placeholder in one piece, outside comments`);
  }
  return { head: headOut ? `${headOut}\n` : '', body: bodyOut, styleHashes: [...new Set(styleHashes)] };
}

