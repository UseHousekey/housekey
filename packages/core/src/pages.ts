import { html, type SafeHtml } from './escape';
import { pageHeaders, type PageHeaderOptions } from './http/headers';
import type { Translate } from './i18n';

export const FRAMEWORK_CSS = '/_hk/hk.css';
// An explicit icon keeps browsers from requesting /favicon.ico with a join URL as Referer.
export const FRAMEWORK_ICON = '/_hk/icon.svg';

interface LayoutOptions {
  locale: string;
  title: string;
  body: SafeHtml;
  /** Extra same-origin stylesheets after the framework CSS (app theme colours). */
  stylesheets?: string[];
}

function layout({ locale, title, body, stylesheets = [] }: LayoutOptions): string {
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

function simple(t: Translate, prefix: 'gone' | 'setup' | 'notFound' | 'error', extra?: SafeHtml) {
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

export function setupPlaceholderPage(locale: string, t: Translate): Response {
  return htmlPage(200, {
    locale,
    title: t('setup.title'),
    body: simple(t, 'setup', html`<p class="hk-muted">${t('setup.devHint')}</p>`),
  });
}

export function notFoundPage(locale: string, t: Translate): Response {
  return htmlPage(404, { locale, title: t('notFound.title'), body: simple(t, 'notFound') });
}

export function errorPage(locale: string, t: Translate): Response {
  return htmlPage(500, { locale, title: t('error.title'), body: simple(t, 'error') });
}

export function noAppPage(locale: string, t: Translate, personName: string): Response {
  return htmlPage(200, {
    locale,
    title: t('noApp.title'),
    body: html`<h1>${t('noApp.heading', { name: personName })}</h1>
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
