import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { BuildError, type Warn } from './errors.js';

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

export const RUNTIME_PLACEHOLDER = '<!--hk:runtime-->';
const ALLOWED_ROOT_PREFIXES = ['/_hk/', '/api/', '/manifest/'];
const APPLE_LINK_RELS = new Set(['apple-touch-icon', 'apple-touch-icon-precomposed']);
const REPLACED_META_NAMES = new Set([
  'theme-color',
  'apple-mobile-web-app-capable',
  'apple-mobile-web-app-title',
  'mobile-web-app-capable',
]);

export interface HeadOptions {
  id: string;
  version: string;
  /** Title for the iOS home screen (`shortName` or `name`). */
  title: string;
  themeColor: string;
  /** Path of the Apple touch icon relative to the app folder. */
  appleTouchIcon: string;
  /**
   * The caller has read the manifest and Apple touch icon links (see `readHeadLinks`), so they are
   * removed without a warning.
   */
  linksRead?: boolean;
  /** The app offers installing itself (`housekey.install: "own"`): boot.js then holds back the browser's own install banner. */
  ownInstall?: boolean;
}

function attr(el: Element, name: string): string | undefined {
  return el.attrs.find((a) => a.name === name)?.value;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function* elements(node: Node): Generator<Element> {
  if ('tagName' in node) yield node;
  if ('childNodes' in node) for (const child of node.childNodes) yield* elements(child);
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

/** Extends a removal to its whole line when the element stands alone on that line. */
function removalRange(html: string, start: number, end: number): [number, number] {
  const lineStart = html.lastIndexOf('\n', start - 1) + 1;
  const trailing = /^[ \t]*\r?\n/.exec(html.slice(end));
  if (html.slice(lineStart, start).trim() === '' && trailing) return [lineStart, end + trailing[0].length];
  return [start, end];
}

function fileUrl(id: string, path: string): string {
  return `/apps/${id}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

/** The `href`s of the manifest and Apple touch icon links in `index.html`, in document order. */
export function readHeadLinks(source: string): { manifest: string[]; appleTouchIcons: string[] } {
  const manifest: string[] = [];
  const appleTouchIcons: string[] = [];
  for (const el of elements(parse(source))) {
    if (el.tagName !== 'link') continue;
    const href = attr(el, 'href');
    if (href === undefined) continue;
    const rels = (attr(el, 'rel') ?? '').toLowerCase().split(/\s+/);
    if (rels.includes('manifest')) manifest.push(href);
    else if (rels.some((r) => APPLE_LINK_RELS.has(r))) appleTouchIcons.push(href);
  }
  return { manifest, appleTouchIcons };
}

/**
 * Prepares an app's `index.html` at build time (parsed with parse5; edits are applied to the original
 * text, so the rest of the file stays byte-for-byte the same): sets `<base href="/apps/<id>/">`,
 * replaces the app's manifest, theme-color and Apple web-app tags with the framework's, adds the
 * runtime placeholder and puts `/_hk/boot.js` before the first script. A leading byte order mark
 * is dropped.
 */
export function processHead(source: string, options: HeadOptions, warn: Warn): string {
  const html = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const base = `/apps/${options.id}/`;
  const document = parse(html, { sourceCodeLocationInfo: true });
  const htmlEl = document.childNodes.find((n): n is Element => 'tagName' in n && n.tagName === 'html');
  const head = htmlEl?.childNodes.find((n): n is Element => 'tagName' in n && n.tagName === 'head');
  if (!head?.sourceCodeLocation?.startTag) throw new BuildError('index.html has no <head> element');

  const edits: Edit[] = [];
  const remove = (el: Element, reason: string) => {
    const loc = el.sourceCodeLocation;
    if (!loc) return;
    const [start, end] = removalRange(html, loc.startOffset, loc.endOffset);
    edits.push({ start, end, text: '' });
    if (reason) warn(reason);
  };

  let charset: Element | undefined;
  let firstScript: Element | undefined;
  for (const el of elements(document)) {
    const tag = el.tagName;
    if (tag === 'base') {
      const href = attr(el, 'href');
      // "/" and "./" are what Blazor and plain templates ship; replacing them is expected.
      const expected = href === base || href === '/' || href === './';
      remove(el, expected ? '' : `<base href="${href ?? ''}"> replaced by <base href="${base}">`);
      continue;
    }
    if (tag === 'link') {
      const rels = (attr(el, 'rel') ?? '').toLowerCase().split(/\s+/);
      if (rels.includes('manifest') || rels.some((r) => APPLE_LINK_RELS.has(r))) {
        remove(el, options.linksRead ? '' : `removed <link rel="${attr(el, 'rel')}">; the framework adds its own`);
        continue;
      }
    }
    if (tag === 'meta') {
      const name = (attr(el, 'name') ?? '').toLowerCase();
      if (REPLACED_META_NAMES.has(name)) {
        remove(el, `removed <meta name="${name}">; the framework adds its own`);
        continue;
      }
      if (!charset && attr(el, 'charset') !== undefined && el.parentNode === head) charset = el;
    }
    if (tag === 'script' && !firstScript) firstScript = el;
    for (const name of ['src', 'href'] as const) {
      const value = attr(el, name);
      if (value && value !== '/' && value.startsWith('/') && !value.startsWith('//') && !value.startsWith(base) && !ALLOWED_ROOT_PREFIXES.some((p) => value.startsWith(p))) {
        warn(`<${tag} ${name}="${value}"> is root-absolute outside ${base}; use a relative URL (with Vite, set base: './')`);
      }
    }
  }
  if (/serviceWorker\s*\.\s*register/.test(html)) {
    warn('index.html registers a service worker; apps must not, the framework owns /sw.js');
  }

  const tags = [
    `<base href="${base}">`,
    `<link rel="manifest" href="/manifest/${options.id}.webmanifest?v=${options.version}">`,
    `<meta name="theme-color" content="${options.themeColor}">`,
    `<link rel="apple-touch-icon" href="${escapeAttr(fileUrl(options.id, options.appleTouchIcon))}">`,
    `<meta name="apple-mobile-web-app-title" content="${escapeAttr(options.title)}">`,
    '<meta name="apple-mobile-web-app-capable" content="yes">',
    '<meta name="mobile-web-app-capable" content="yes">',
    RUNTIME_PLACEHOLDER,
  ];
  const boot = `<script src="/_hk/boot.js" data-app="${options.id}" data-version="${options.version}"${options.ownInstall ? ' data-install="own"' : ''}></script>`;
  const firstScriptAt = firstScript?.sourceCodeLocation?.startOffset;
  let insertAt = charset?.sourceCodeLocation?.endOffset ?? head.sourceCodeLocation.startTag.endOffset;
  // boot.js reads the runtime data and needs the base, so it must never precede them.
  if (firstScriptAt !== undefined && firstScriptAt < insertAt) insertAt = firstScriptAt;
  const bootInBlock = firstScriptAt === undefined || firstScriptAt === insertAt;
  if (bootInBlock) tags.push(boot);
  edits.push({ start: insertAt, end: insertAt, text: `\n${tags.join('\n')}${firstScriptAt === insertAt ? '\n' : ''}` });
  if (firstScriptAt !== undefined && !bootInBlock) edits.push({ start: firstScriptAt, end: firstScriptAt, text: `${boot}\n` });

  // Applied from the end so earlier offsets stay valid; at equal offsets removals go before inserts.
  edits.sort((a, b) => b.start - a.start || b.end - b.start - (a.end - a.start));
  let out = html;
  for (const edit of edits) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}
