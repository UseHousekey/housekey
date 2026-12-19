import { html, type SafeHtml } from './escape';
import { pageHeaders, type PageHeaderOptions } from './http/headers';
import type { Translate } from './i18n';
import { setupOutputTexts } from './i18n/setup-output';

export const FRAMEWORK_CSS = '/_hk/hk.css';
// An explicit icon keeps browsers from requesting /favicon.ico with a join URL as Referer.
export const FRAMEWORK_ICON = '/_hk/icon.svg';

interface LayoutOptions {
  locale: string;
  title: string;
  body: SafeHtml;
  /** Extra same-origin stylesheets after the framework CSS (app theme colours). */
  stylesheets?: string[];
  /** Same-origin scripts, loaded deferred. */
  scripts?: string[];
}

function layout({ locale, title, body, stylesheets = [], scripts = [] }: LayoutOptions): string {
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
`)}</head>
<body>
<main class="hk-card">
${body}
</main>
</body>
</html>
`.value;
}

export function htmlPage(status: number, options: LayoutOptions, headers: PageHeaderOptions = {}): Response {
  return new Response(layout(options), { status, headers: pageHeaders(headers) });
}

function simple(t: Translate, prefix: 'gone' | 'notFound' | 'error', extra?: SafeHtml) {
  return html`<h1>${t(`${prefix}.heading`)}</h1>
<p>${t(`${prefix}.body`)}</p>
${extra}`;
}

export interface WelcomePageOptions {
  /** Shown after a failed `POST /pair`; also makes the code form visible outside standalone mode. */
  pairError?: 'invalid' | 'rate_limited';
  status?: number;
  headers?: Record<string, string>;
}

/**
 * Welcome page for devices without a session. In an installed app (standalone display mode, where
 * iOS gives the app its own cookie jar) CSS swaps the text for the pairing-code form.
 */
export function welcomePage(locale: string, t: Translate, options: WelcomePageOptions = {}): Response {
  const error = options.pairError === 'invalid' ? t('pair.invalid') : options.pairError === 'rate_limited' ? t('pair.rateLimited') : null;
  const body = html`<section class="hk-browser-only${error ? ' hk-hidden' : ''}">
<h1>${t('welcome.heading')}</h1>
<p>${t('welcome.body')}</p>
</section>
<section class="hk-pair${error ? ' hk-pair-shown' : ''}">
<h1>${t('pair.heading')}</h1>
<p>${t('pair.body')}</p>
${error ? html`<p class="hk-notice" role="alert">${error}</p>` : ''}
<form method="post" action="/pair">
<label for="hk-pair-code">${t('pair.label')}</label>
<input id="hk-pair-code" name="code" class="hk-input" inputmode="numeric" autocomplete="one-time-code" maxlength="9" required>
<button type="submit" class="hk-button">${t('pair.button')}</button>
</form>
</section>`;
  return htmlPage(options.status ?? 200, { locale, title: t('welcome.title'), body }, { extra: options.headers ?? {} });
}

export function gonePage(locale: string, t: Translate): Response {
  return htmlPage(410, { locale, title: t('gone.title'), body: simple(t, 'gone') }, {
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

export interface JoinPageOptions {
  personName: string;
  inAppBrowser: boolean;
  /** Theme stylesheet of the person's app (`/_hk/theme/<id>.css`), built from a validated id. */
  themeCss?: string | null;
  /** Name of the other person this device is currently signed in as. */
  signedInAs?: string | null;
}

export function joinPage(locale: string, t: Translate, options: JoinPageOptions): Response {
  const body = html`<h1>${t('join.heading', { name: options.personName })}</h1>
${options.inAppBrowser ? html`<p class="hk-notice" role="alert">${t('join.inAppBrowser')}</p>` : ''}
${options.signedInAs ? html`<p class="hk-notice">${t('join.signedInAs', { current: options.signedInAs, name: options.personName })}</p>` : ''}
<p>${t('join.body')}</p>
<form method="post">
<button type="submit" class="hk-button">${t('join.button')}</button>
</form>`;
  const stylesheets = options.themeCss ? [options.themeCss] : [];
  return htmlPage(200, { locale, title: t('join.title'), body, stylesheets }, {
    // Not no-referrer: browsers then send `Origin: null` on the form POST, which the CSRF check rejects.
    // same-origin still keeps the token URL from leaking to other sites.
    referrerPolicy: 'same-origin',
    extra: { 'X-Robots-Tag': 'noindex' },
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
