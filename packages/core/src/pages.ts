import { appFileUrl, templateParts, type HousekeyAppEntry, type HousekeyPageTemplate } from './apps.js';
import { escapeHtml, html, rawHtml, type SafeHtml } from './escape.js';
import { pageHeaders, type PageHeaderOptions } from './http/headers.js';
import type { Translate } from './i18n/index.js';
import { setupOutputTexts } from './i18n/setup-output.js';
import type { LocalText } from './modules.js';

export const FRAMEWORK_CSS = '/_hk/hk.css';
// An explicit icon keeps browsers from requesting /favicon.ico with a join URL as Referer.
export const FRAMEWORK_ICON = '/_hk/icon.svg';
/**
 * Clears what apps stored on the device (caches, web storage, IndexedDB, files) as it loads, on the
 * framework pages a device sees without a working session. The page does it, not a
 * `Clear-Site-Data` header: Chrome on a phone holds a response carrying that header for minutes
 * while it clears, and the cookie it then applies late can delete a newer sign-in.
 */
export const CLEAR_SCRIPT = '/_hk/clear.js';

interface HeadOptions {
  locale: string;
  title: string;
  /** Extra same-origin stylesheets after the framework CSS (app theme colours). */
  stylesheets?: string[];
  /** Same-origin scripts, loaded deferred. */
  scripts?: string[];
  /** More head elements, such as link preview tags, after the stylesheets. */
  head?: SafeHtml;
  /** Adds the clearing script; see {@link CLEAR_SCRIPT}. */
  clear?: boolean;
}

interface LayoutOptions extends HeadOptions {
  body: SafeHtml;
}

function documentHead({ locale, title, stylesheets = [], scripts = [], head, clear }: HeadOptions): SafeHtml {
  return html`<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<link rel="icon" href="${FRAMEWORK_ICON}" type="image/svg+xml">
<link rel="stylesheet" href="${FRAMEWORK_CSS}">
${stylesheets.map((href) => html`<link rel="stylesheet" href="${href}">
`)}${scripts.map((src) => html`<script src="${src}" defer></script>
`)}${clear ? html`<script src="${CLEAR_SCRIPT}" defer></script>
` : ''}${head}</head>
`;
}

function layout(options: LayoutOptions): string {
  return html`${documentHead(options)}<body>
<main class="hk-card">
${options.body}
</main>
</body>
</html>
`.value;
}

export function htmlPage(status: number, options: LayoutOptions, headers: PageHeaderOptions = {}): Response {
  return new Response(layout(options), { status, headers: pageHeaders(headers) });
}

function simple(t: Translate, prefix: 'gone' | 'used' | 'notFound' | 'error', extra?: SafeHtml) {
  return html`<h1>${t(`${prefix}.heading`)}</h1>
<p>${t(`${prefix}.body`)}</p>
${extra}`;
}

/** The text for the page's language, else the English one. */
function localText(text: LocalText, locale: string): string {
  return typeof text === 'string' ? text : Object.hasOwn(text, locale) ? text[locale]! : text.en;
}

/** Fills `{name}` in one pass, so a name that itself contains `{name}` stays as typed. */
function fillName(text: string, name: string): string {
  return text.split('{name}').join(name);
}

/**
 * A greeting without its `{name}` placeholder, for link previews: "Welcome, {name}!" becomes
 * "Welcome!". It is built from the app's text, never from the filled-in one, so no part of the
 * name can end up in it.
 */
export function withoutName(text: string): string {
  const out = text
    .split('{name}')
    .join(' ')
    .replace(/\s+([,.!?;:])/g, '$1')
    .replace(/[,;:]+(?=[.!?]|$)/g, '')
    .replace(/[,;:]+(?=[,;:])/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const trimmed = out.replace(/^[,.!?;:\s]+/, '');
  return trimmed === out ? out : trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function themeStylesheets(app: HousekeyAppEntry | null): string[] {
  return app ? [`/_hk/theme/${app.id}.css`] : [];
}

/** The app's icon and name at the top of a framework page, and its image if it has one. */
function appHeader(app: HousekeyAppEntry | null, page: 'join' | 'welcome'): SafeHtml | '' {
  if (!app) return '';
  const [width, height] = app.icon.sizes.split('x');
  const image = app[page]?.image;
  return html`<p class="hk-app"><img class="hk-app-icon" src="${appFileUrl(app.id, app.icon.src)}" alt="" width="${width}" height="${height}">${page === 'join' && app.join?.showName === false ? '' : html` <span>${app.name}</span>`}</p>
${image ? html`<img class="hk-image" src="${appFileUrl(app.id, image.src)}" alt="" width="${String(image.width)}" height="${String(image.height)}">
` : ''}`;
}

/**
 * Policy of a page rendered from an app's template: no scripts but the framework's clearing script,
 * no plugins, no base, forms only to this site, and styles, images and fonts only from the
 * framework's CSS and the app's own folder.
 * Path-restricted sources need the origin; a path in a source is not checked after a redirect,
 * which keeps this a guard rail next to the build's checks rather than the only one.
 */
export function templateCsp(origin: string, appId: string, styleHashes: readonly string[]): string {
  const appFiles = `${origin}/apps/${appId}/`;
  return [
    "default-src 'none'",
    `script-src ${origin}${CLEAR_SCRIPT}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ['style-src', `${origin}${FRAMEWORK_CSS}`, `${origin}/_hk/theme/${appId}.css`, appFiles, ...styleHashes].join(' '),
    `img-src ${origin}${FRAMEWORK_ICON} ${appFiles}`,
    `font-src ${appFiles}`,
  ].join('; ');
}

interface TemplatePageOptions {
  locale: string;
  title: string;
  app: HousekeyAppEntry;
  template: HousekeyPageTemplate;
  origin: string;
  head?: SafeHtml;
  clear: boolean;
  /** What `{{name}}`, `{{join}}`, `{{pair}}` and `{{admin}}` become. A block without its placeholder goes at the end of the body. */
  slots: { name?: string; join?: SafeHtml; pair?: SafeHtml; admin?: SafeHtml };
}

function templatePage(status: number, options: TemplatePageOptions, headers: PageHeaderOptions): Response {
  const { template, slots } = options;
  const parts = templateParts(template.body);
  const used = new Set(parts.filter((_, i) => i % 2 === 1));
  let body = '';
  for (const [i, part] of parts.entries()) {
    if (i % 2 === 0) body += part;
    else if (part === 'name') body += escapeHtml(slots.name ?? '');
    else body += slots[part as 'join' | 'pair' | 'admin']?.value ?? '';
  }
  const missing = (['join', 'pair', 'admin'] as const).filter((slot) => slots[slot] && !used.has(slot)).map((slot) => slots[slot]!.value);
  if (missing.length > 0) body = `${body.slice(0, -'</body>'.length)}${missing.join('\n')}\n</body>`;
  const page = html`${documentHead({
    locale: options.locale,
    title: options.title,
    stylesheets: themeStylesheets(options.app),
    head: html`${options.head}${rawHtml(template.head)}`,
    clear: options.clear,
  })}${rawHtml(body)}
</html>
`.value;
  const csp = templateCsp(options.origin, options.app.id, template.styleHashes);
  return new Response(page, { status, headers: pageHeaders({ ...headers, extra: { ...headers.extra, 'Content-Security-Policy': csp } }) });
}

export type PairingPlatform = 'ios' | 'ipados';

/**
 * Which visitors get the pairing form in an installed app, from the User-Agent. On iPhone and iPad a
 * home-screen app has its own cookie jar: current iOS copies Safari's into it when it is added, but
 * an app added before joining, or on an older iOS, starts signed out even when Safari is signed in; on
 * Android and desktops the installed app shares the browser's sign-in, so a code could never help.
 * iPadOS Safari poses as a Mac, so for `'ipados'` the page shows the form only with a touch screen.
 */
export function pairingPlatform(userAgent: string | null): PairingPlatform | null {
  if (!userAgent) return null;
  if (/iPhone|iPad|iPod/.test(userAgent)) return 'ios';
  return /Macintosh/.test(userAgent) ? 'ipados' : null;
}

export interface WelcomePageOptions {
  /** Shown after a failed `POST /pair`; also makes the code form visible outside standalone mode. */
  pairError?: 'invalid' | 'rate_limited';
  /** From {@link pairingPlatform}; without it the page has no pairing form, except after a failed code. */
  pairing?: PairingPlatform | null;
  status?: number;
  headers?: Record<string, string>;
  /** The default app, when it sets welcome page options; null keeps the built-in page. */
  app?: HousekeyAppEntry | null;
  /** Origin of the request, for the policy of a templated page. */
  origin?: string;
  /** Clear what apps stored on the device as the page loads (default); not for a device that is signed in. */
  clear?: boolean;
}

function pairSection(t: Translate, error: string | null, platform: PairingPlatform | null): SafeHtml {
  return html`<section class="hk-pair${platform ? ` hk-${platform}` : ''}${error ? ' hk-pair-shown' : ''}">
<h1>${t('pair.heading')}</h1>
<p>${t('pair.body')}</p>
${error ? html`<p class="hk-notice" role="alert">${error}</p>` : ''}
<form method="post" action="/pair">
<label for="hk-pair-code">${t('pair.label')}</label>
<input id="hk-pair-code" name="code" class="hk-input" inputmode="numeric" autocomplete="one-time-code" maxlength="9" required>
<button type="submit" class="hk-button">${t('pair.button')}</button>
</form>
</section>`;
}

/** The quiet line that leads an admin who lost their signed-in device to passkey sign-in. */
function adminLink(t: Translate): SafeHtml {
  return html`<a href="/admin/">${t('welcome.admin')}</a>`;
}

/**
 * Welcome page for devices without a session. In an installed app on iPhone or iPad (standalone
 * display mode, where iOS gives the app its own cookie jar) CSS swaps the text for the pairing-code
 * form; other devices get no form, as their installed app shares the browser's sign-in. A line
 * points the admin to passkey sign-in, except in that pairing view. With an app that sets welcome
 * options, the page carries its icon, name, colours and text, or is rendered from its
 * `welcome.html`, where the pairing form goes at `{{pair}}` and the admin line at `{{admin}}`.
 */
export function welcomePage(locale: string, t: Translate, options: WelcomePageOptions = {}): Response {
  const error = options.pairError === 'invalid' ? t('pair.invalid') : options.pairError === 'rate_limited' ? t('pair.rateLimited') : null;
  const app = options.app?.welcome ? options.app : null;
  const status = options.status ?? 200;
  const headers = { extra: { Vary: 'Cookie, User-Agent', ...options.headers } };
  const platform = options.pairing ?? null;
  const clear = options.clear ?? true;
  const withPair = error !== null || platform !== null;
  const template = app?.welcome?.template;
  if (app && template) {
    const pair = withPair
      ? html`<div class="hk-frame hk-frame-pair">
${pairSection(t, error, platform)}
</div>`
      : undefined;
    const admin = html`<p class="hk-admin hk-muted hk-browser-only${platform ? ` hk-${platform}` : ''}">${adminLink(t)}</p>`;
    return templatePage(status, { locale, title: t('welcome.title'), app, template, origin: options.origin ?? '', clear, slots: { pair, admin } }, headers);
  }
  const text = app?.welcome?.text;
  const body = html`${appHeader(app, 'welcome')}<section class="hk-browser-only${platform ? ` hk-${platform}` : ''}${error ? ' hk-hidden' : ''}">
<h1>${t('welcome.heading')}</h1>
<p>${text ? localText(text, locale) : t('welcome.body')}</p>
<p class="hk-admin hk-muted">${adminLink(t)}</p>
</section>
${withPair ? pairSection(t, error, platform) : ''}`;
  return htmlPage(status, { locale, title: t('welcome.title'), body, stylesheets: themeStylesheets(app), clear }, headers);
}

export interface JoinPageOptions {
  personName: string;
  inAppBrowser: boolean;
  /** The app the person is invited to (or the default app); its look, texts and template. */
  app?: HousekeyAppEntry | null;
  /** Name of the other person this device is currently signed in as. */
  signedInAs?: string | null;
  /** Origin of the request, for absolute URLs in link previews and the policy of a templated page. */
  origin?: string;
  /**
   * Clear what apps stored on the device as the page loads: for a device without a working session.
   * A signed-in device keeps its data when a link is opened and not used; after Join the toolkit
   * sees another person and clears then.
   */
  clear: boolean;
}

/**
 * Open Graph tags for link previews of a join link. The person's name stays out unless the app sets
 * `previewName`, because a preview in a group chat is seen by everyone in it. The app's name is left
 * out when the app sets `join.showName` to false.
 */
function previewTags(locale: string, t: Translate, options: JoinPageOptions): SafeHtml {
  const app = options.app ?? null;
  const withName = app?.previewName === true;
  const name = options.personName;
  const appName = app && app.join?.showName !== false ? app.name : null;
  const title = appName === null
    ? withName ? t('join.previewTitlePerson', { name }) : t('join.previewTitlePlain')
    : withName ? t('join.previewTitleName', { app: appName, name }) : t('join.previewTitle', { app: appName });
  const text = app?.join?.text ? localText(app.join.text, locale) : null;
  const fromText = text ? (withName ? fillName(text, name) : withoutName(text)) : '';
  const description = fromText || (withName ? t('join.previewBodyName', { name }) : t('join.previewBody'));
  const [width, height] = app ? app.icon.sizes.split('x') : [];
  return html`<meta property="og:type" content="website">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
${app ? html`<meta property="og:image" content="${`${options.origin ?? ''}${appFileUrl(app.id, app.icon.src)}`}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="${width}">
<meta property="og:image:height" content="${height}">
` : ''}`;
}

/**
 * The join page. It holds the invite token, so no app code runs on it: an app can set a greeting,
 * an image or a `join.html` template, and the framework always renders the notices and the Join
 * form itself (in a template at `{{join}}`).
 */
export function joinPage(locale: string, t: Translate, options: JoinPageOptions): Response {
  const app = options.app ?? null;
  const notices = html`${options.inAppBrowser ? html`<p class="hk-notice" role="alert">${t('join.inAppBrowser')}</p>` : ''}
${options.signedInAs ? html`<p class="hk-notice">${t('join.signedInAs', { current: options.signedInAs, name: options.personName })}</p>` : ''}`;
  const form = html`<form method="post">
<button type="submit" class="hk-button">${t('join.button')}</button>
</form>`;
  const headers: PageHeaderOptions = {
    // Not no-referrer: browsers then send `Origin: null` on the form POST, which the CSRF check rejects.
    // same-origin still keeps the token URL from leaking to other sites.
    referrerPolicy: 'same-origin',
    extra: { 'X-Robots-Tag': 'noindex' },
  };
  const head = previewTags(locale, t, options);
  const template = app?.join?.template;
  if (app && template) {
    const join = html`<div class="hk-frame">
${notices}
${form}
</div>`;
    return templatePage(200, { locale, title: t('join.title'), app, template, origin: options.origin ?? '', head, clear: options.clear, slots: { name: options.personName, join } }, headers);
  }
  const text = app?.join?.text;
  const greeting = text ? fillName(localText(text, locale), options.personName) : t('join.heading', { name: options.personName });
  const body = html`${appHeader(app, 'join')}<h1${text ? html` class="hk-greeting"` : ''}>${greeting}</h1>
${notices}
<p>${t('join.body')}</p>
${form}`;
  return htmlPage(200, { locale, title: t('join.title'), body, stylesheets: themeStylesheets(app), head, clear: options.clear }, headers);
}

export function gonePage(locale: string, t: Translate): Response {
  return htmlPage(410, { locale, title: t('gone.title'), body: simple(t, 'gone') }, {
    referrerPolicy: 'no-referrer',
    extra: { 'X-Robots-Tag': 'noindex' },
  });
}

/** An invite link that was used, opened without a sign-in. Names nobody, like {@link gonePage}. */
export function usedPage(locale: string, t: Translate): Response {
  return htmlPage(410, { locale, title: t('used.title'), body: simple(t, 'used'), clear: true }, {
    referrerPolicy: 'no-referrer',
    extra: { 'X-Robots-Tag': 'noindex' },
  });
}

export function notFoundPage(locale: string, t: Translate): Response {
  return htmlPage(404, { locale, title: t('notFound.title'), body: simple(t, 'notFound') });
}

export function errorPage(locale: string, t: Translate): Response {
  return htmlPage(500, { locale, title: t('error.title'), body: simple(t, 'error') });
}

/** Page for a person without an app. While the admin views as them it says so and links back. */
export function noAppPage(locale: string, t: Translate, personName: string, viewAs = false): Response {
  return htmlPage(200, {
    locale,
    title: t('noApp.title'),
    body: html`${viewAs ? html`<p class="hk-notice" role="status">${t('viewAs.banner', { name: personName })} <a href="/admin/">${t('viewAs.backToAdmin')}</a></p>
` : ''}<h1>${t('noApp.heading', { name: personName })}</h1>
<p>${t('noApp.body')}</p>`,
  });
}

const IN_APP_BROWSER_MARKERS = [
  /\bFBAN\b|\bFBAV\b|\bFB_IAB\b|\bFBIOS\b/,
  /\bInstagram\b/,
  /\bWhatsApp\b/i,
  /\bLinkedInApp\b/,
  /\bGmail\b|\bGSA\//,
  /\bLine\//,
  /; wv\)/,
  /\bWebView\b/,
];

/** Detects in-app browsers (WhatsApp, Instagram, Facebook, Gmail, LinkedIn, generic WebViews) by User-Agent. */
export function isInAppBrowser(userAgent: string | null): boolean {
  if (!userAgent) return false;
  return IN_APP_BROWSER_MARKERS.some((re) => re.test(userAgent));
}

export const SETUP_SCRIPT = '/_hk/setup.js';

/**
 * First-run setup and recovery. The flow runs in `/_hk/setup.js` (passkeys need script); texts the
 * script shows are passed as data attributes so the page stays translated and CSP-clean.
 */
export function setupPage(
  locale: string,
  t: Translate,
  mode: { recovery: boolean; source: 'configured' | 'generated'; configuredRetired: boolean },
  setupCodeTooShort = false,
  codeSource: 'cloudflare' | 'server-output' = 'cloudflare',
): Response {
  const codeHint = mode.source === 'configured' ? t('setup.codeConfigured') : t('setup.codeGenerated');
  const outputTexts = setupOutputTexts[locale] ?? setupOutputTexts.en!;
  const notices = [
    ...(setupCodeTooShort && !mode.recovery ? [t('setup.codeTooShort')] : []),
    ...(mode.configuredRetired ? [t('setup.codeRetired')] : []),
  ];
  const body = html`<div id="hk-setup"
 data-msg-invalid="${t('setup.invalidCode')}"
 data-msg-rate-limited="${t('setup.rateLimited')}"
 data-msg-failed="${t('setup.passkeyFailed')}"
 data-msg-unsupported="${t('setup.unsupported')}"
 data-msg-error="${t('setup.error')}"
 data-msg-recovering="${t('setup.recoveringFor')}"
 data-msg-name="${t('setup.nameRequired')}"
 data-msg-working="${t('setup.working')}">
<h1>${mode.recovery ? t('setup.recoveryHeading') : t('setup.heading')}</h1>
<p>${mode.recovery ? t('setup.recoveryBody') : t('setup.body')}</p>
<noscript><p class="hk-notice">${t('setup.noscript')}</p></noscript>
${notices.map((n) => html`<p class="hk-notice">${n}</p>
`)}
<form id="hk-setup-code">
<label for="hk-setup-code-input">${t('setup.codeLabel')}</label>
<input id="hk-setup-code-input" name="code" class="hk-input" autocomplete="off" autocapitalize="characters" spellcheck="false" required>
<p class="hk-muted">${codeHint}</p>
${mode.source !== 'generated'
    ? ''
    : codeSource === 'server-output'
      ? html`<ol class="hk-muted hk-setup-where">
<li>${outputTexts.findOutput}</li>
<li>${outputTexts.findSqlite}<pre class="hk-code">sqlite3 housekey.db "SELECT generated_code FROM hk_setup"</pre></li>
</ol>`
      : html`<ol class="hk-muted hk-setup-where">
<li>${t('setup.findConsole')}<pre class="hk-code">SELECT generated_code FROM hk_setup</pre></li>
<li>${t('setup.findLogs')}</li>
<li>${t('setup.findWrangler')}<pre class="hk-code">npx wrangler d1 execute DB --remote --command "SELECT generated_code FROM hk_setup"</pre></li>
</ol>`}
<button type="submit" class="hk-button">${t('setup.continue')}</button>
</form>
<form id="hk-setup-name" hidden>
<p id="hk-setup-recovering" hidden></p>
<div id="hk-setup-name-field">
<label for="hk-setup-name-input">${t('setup.nameLabel')}</label>
<input id="hk-setup-name-input" name="name" class="hk-input" autocomplete="name" maxlength="100">
</div>
<p class="hk-muted">${t('setup.passkeyHint')}</p>
<button type="submit" class="hk-button">${t('setup.createPasskey')}</button>
</form>
<p id="hk-setup-status" class="hk-notice" role="alert" hidden></p>
</div>`;
  return htmlPage(200, { locale, title: t('setup.title'), body, scripts: [SETUP_SCRIPT] }, { extra: { 'X-Robots-Tag': 'noindex' } });
}

export const SIGNIN_SCRIPT = '/_hk/signin.js';

/**
 * `/admin/` for a device without an admin session: the admin signs in with their passkey. The
 * ceremony runs in `/_hk/signin.js`; its texts travel as data attributes, as on the setup page.
 */
export function adminSignInPage(locale: string, t: Translate, options: { signedInAs?: string | null } = {}): Response {
  const body = html`<div id="hk-signin"
 data-msg-working="${t('signin.working')}"
 data-msg-refused="${t('signin.refused')}"
 data-msg-cancelled="${t('signin.cancelled')}"
 data-msg-expired="${t('signin.expired')}"
 data-msg-unsupported="${t('signin.unsupported')}"
 data-msg-error="${t('signin.error')}">
<h1>${t('signin.heading')}</h1>
<p>${t('signin.body')}</p>
<noscript><p class="hk-notice">${t('signin.noscript')}</p></noscript>
${options.signedInAs ? html`<p class="hk-notice">${t('signin.signedInAs', { name: options.signedInAs })}</p>
` : ''}<button id="hk-signin-button" type="button" class="hk-button">${t('signin.button')}</button>
<p id="hk-signin-status" class="hk-notice" role="alert" hidden></p>
<p class="hk-muted hk-signin-other">${options.signedInAs ? html`<a href="/">${t('signin.backToApp')}</a>` : t('signin.notAdmin')}</p>
</div>`;
  return htmlPage(200, { locale, title: t('signin.title'), body, scripts: [SIGNIN_SCRIPT] }, {
    extra: { 'X-Robots-Tag': 'noindex', 'X-Frame-Options': 'DENY', 'Cross-Origin-Opener-Policy': 'same-origin' },
  });
}
