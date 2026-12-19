import type { MeResponse } from '@housekey/core';
import { catalogs, DEFAULT_LOCALE, type MessageKey } from '@housekey/core/i18n';

export type { MeResponse };
export type Me = MeResponse;

/**
 * Error thrown by the toolkit. `status` is the HTTP status; 0 means the request never got an
 * answer (`network`) or was not sent (`not_ready`). `message` always starts with the code, so it
 * stays useful where only the message survives (for example a Blazor `JSException`).
 */
export class HousekeyError extends Error {
  /** Seconds to wait before trying again, from `Retry-After` (with `rate_limited`). */
  readonly retryAfter?: number;
  /** Stable detail code from the server, when it sent one. */
  readonly reason?: string;
  /** The server's own message, without the code prefix. */
  readonly detail?: string;

  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
    extra: { retryAfter?: number; reason?: string } = {},
  ) {
    super(message ? `${code}: ${message}` : code);
    this.name = 'HousekeyError';
    if (message !== undefined) this.detail = message;
    if (extra.retryAfter !== undefined) this.retryAfter = extra.retryAfter;
    if (extra.reason !== undefined) this.reason = extra.reason;
  }
}

/** `fetch` options plus `json`: a value sent as the JSON body (the method then defaults to POST). */
export type ApiInit = RequestInit & { json?: unknown };

/** Caches the service worker fills; cleared on sign-out, revocation and app changes. */
export const APP_CACHES = ['hk-pages', 'hk-apps'] as const;
const MODULE_PATTERN = /^[a-z][a-z0-9]{1,31}$/;
const APP_CHECK_INTERVAL_MS = 60_000;

let mePromise: Promise<Me> | null = null;
let meValue: Me | null = null;
/** The person this page was opened for; a different person later means the page is stale. */
let pagePersonId: string | null = null;

export async function clearAppCaches(): Promise<void> {
  if (typeof caches === 'undefined') return;
  await Promise.all(APP_CACHES.map((name) => caches.delete(name).catch(() => false)));
}

function pageLocale(): string {
  const meta = typeof document === 'undefined' ? null : document.querySelector('meta[name="hk-runtime"]');
  return meValue?.locale ?? meta?.getAttribute('data-locale') ?? DEFAULT_LOCALE;
}

function text(key: MessageKey, params: Record<string, string> = {}): string {
  const template = catalogs[pageLocale()]?.[key] ?? catalogs[DEFAULT_LOCALE]![key]!;
  return template.replace(/\{(\w+)\}/g, (m, name: string) => params[name] ?? m);
}

/** Whether this page was served by Housekey (rather than, say, a Vite dev server). */
function servedByHousekey(): boolean {
  return typeof document !== 'undefined' && document.querySelector('script[data-app]') !== null;
}

/** Draws a framework dialog over the app in a closed shadow root; returns a function that removes it. */
function overlay(marker: string, build: (card: HTMLElement, close: () => void) => void): () => void {
  document.querySelector(`[${marker}]`)?.remove();
  const host = document.createElement('div');
  host.setAttribute(marker, '');
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    .backdrop { position: fixed; inset: 0; z-index: 2147483647; display: flex; align-items: center; justify-content: center;
      padding: 1.5rem; background: rgb(0 0 0 / 0.6); font: 1.125rem/1.5 system-ui, sans-serif; }
    .card { max-width: 24rem; padding: 2rem 1.5rem; border-radius: 1rem; background: #fff; color: #1c1917; }
    h1 { margin: 0 0 1rem; font-size: 1.5rem; }
    .code { margin: 0.5rem 0 1rem; font: 700 2.5rem/1.2 ui-monospace, monospace; letter-spacing: 0.08em; text-align: center; }
    button { width: 100%; min-height: 3rem; margin-top: 1rem; border: 0; border-radius: 0.75rem; background: #2554d9; color: #fff; font: inherit; }`;
  const backdrop = document.createElement('div');
  backdrop.className = 'backdrop';
  backdrop.setAttribute('role', 'alertdialog');
  backdrop.setAttribute('aria-modal', 'true');
  const card = document.createElement('div');
  card.className = 'card';
  const close = () => host.remove();
  build(card, close);
  backdrop.append(card);
  root.append(style, backdrop);
  document.body.append(host);
  return close;
}

/** Framework "no access" screen. */
function showNoAccess(): void {
  if (typeof document === 'undefined' || document.querySelector('[data-hk-no-access]')) return;
  overlay('data-hk-no-access', (card) => {
    const heading = document.createElement('h1');
    heading.textContent = text('noAccess.heading');
    const body = document.createElement('p');
    body.textContent = text('noAccess.body');
    const button = document.createElement('button');
    button.textContent = text('noAccess.button');
    button.addEventListener('click', () => location.assign('/'));
    card.append(heading, body, button);
  });
}

/**
 * Runs the framework's handling of an error status from any request to Housekey, for code that
 * doesn't use `api()` (for example a Blazor `HttpClient` handler): on 401 `revoked` it clears the
 * app caches and shows the no-access screen; on 401 `unauthenticated` it goes to `/` (only on pages
 * served by Housekey, so a dev server doesn't reload forever). `body` is the parsed error body.
 */
export async function handleStatus(status: number, body?: { error?: unknown } | null): Promise<void> {
  if (status !== 401) return;
  if (body?.error === 'revoked') {
    meValue = null;
    mePromise = null;
    await clearAppCaches();
    showNoAccess();
  } else if (body?.error === 'unauthenticated' && servedByHousekey()) {
    location.assign('/');
  }
}

function retryAfterOf(res: Response): number | undefined {
  const value = Number(res.headers.get('Retry-After'));
  return Number.isFinite(value) && value >= 0 && res.headers.has('Retry-After') ? value : undefined;
}

type ErrorBody = { error?: unknown; message?: unknown; reason?: unknown };

async function errorFrom(res: Response): Promise<HousekeyError> {
  let data: ErrorBody | null = null;
  try {
    data = (await res.json()) as ErrorBody;
  } catch {
    // Not a framework error body; keep the generic code.
  }
  const code = typeof data?.error === 'string' ? data.error : 'http_error';
  const message = typeof data?.message === 'string' ? data.message : undefined;
  const reason = typeof data?.reason === 'string' ? data.reason : undefined;
  await handleStatus(res.status, data);
  return new HousekeyError(res.status, code, message, { retryAfter: retryAfterOf(res), reason });
}

async function request<T>(url: string, init: ApiInit = {}): Promise<T> {
  const { json, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');
  let body = rest.body;
  let method = rest.method;
  if (json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(json);
    method ??= 'POST';
  }
  let res: Response;
  try {
    res = await fetch(url, { ...rest, method, headers, body, credentials: 'same-origin' });
  } catch (err) {
    throw new HousekeyError(0, 'network', err instanceof Error ? err.message : undefined);
  }
  if (!res.ok) throw await errorFrom(res);
  if (res.status === 204) return undefined as T;
  try {
    return (await res.json()) as T;
  } catch {
    throw new HousekeyError(res.status, 'invalid_response', 'Response is not JSON');
  }
}

/** Who is signed in. Cached per page; `{ refresh: true }` fetches again. */
export function me(opts: { refresh?: boolean } = {}): Promise<Me> {
  if (!mePromise || opts.refresh) {
    const pending = request<Me>('/api/me').then(
      (value) => {
        meValue = value;
        pagePersonId ??= value.person.id;
        return value;
      },
      (err: unknown) => {
        if (mePromise === pending) mePromise = null;
        throw err;
      },
    );
    mePromise = pending;
  }
  return mePromise;
}

/** Whether the signed-in person has a permission. Throws `not_ready` (status 0) until `me()` has resolved. */
export function can(permission: string): boolean {
  if (!meValue) throw new HousekeyError(0, 'not_ready', 'Call and await me() before can()');
  return meValue.permissions.includes(permission);
}

/**
 * Calls a module API: `/api/<module><path>`, where `path` is `""` or starts with `/` and may carry
 * a query string (`'/?limit=20'`); encode parameters with `encodeURIComponent`. Sends `json` as a
 * JSON body (with POST unless `method` says otherwise) and returns the parsed JSON response, or
 * `undefined` for 204. Rejects with a `HousekeyError`, or a `TypeError` for a bad module id, a
 * path that leaves `/api/<module>/`, or `json` with GET or HEAD.
 */
export async function api<T = unknown>(module: string, path = '', init: ApiInit = {}): Promise<T> {
  if (!MODULE_PATTERN.test(module)) throw new TypeError(`Invalid module id "${module}"`);
  if (path !== '' && !path.startsWith('/')) throw new TypeError('path must be "" or start with "/"');
  // Resolved the way the browser will (dot segments, also percent-encoded ones), so a path built
  // from untrusted input can't reach another module or a framework endpoint.
  const base = `/api/${module}`;
  const { pathname } = new URL(`${base}${path}`, 'http://housekey.invalid');
  if (pathname !== base && !pathname.startsWith(`${base}/`)) throw new TypeError(`path must stay under ${base}/`);
  const method = (init.method ?? (init.json !== undefined ? 'POST' : 'GET')).toUpperCase();
  if (init.json !== undefined && (method === 'GET' || method === 'HEAD')) throw new TypeError(`a ${method} request can't have a json body`);
  return request<T>(`${base}${path}`, init);
}

/**
 * Signs this device out, clears the app caches and goes to `/`. Rejects without changing anything
 * when the server can't be reached (`network`) or refuses: while the admin views the app as
 * someone it rejects with `view_as_read_only`, because the device is the admin's and only the
 * admin section ends view-as.
 */
export async function signOut(): Promise<void> {
  let res: Response;
  try {
    res = await fetch('/api/me/signout', { method: 'POST', credentials: 'same-origin' });
  } catch (err) {
    throw new HousekeyError(0, 'network', err instanceof Error ? err.message : undefined);
  }
  // 401: this device was already signed out or revoked, which is what was asked for.
  if (!res.ok && res.status !== 401) {
    let data: ErrorBody | null = null;
    try {
      data = (await res.json()) as ErrorBody;
    } catch {
      // keep the generic code
    }
    throw new HousekeyError(res.status, typeof data?.error === 'string' ? data.error : 'http_error', typeof data?.message === 'string' ? data.message : undefined);
  }
  meValue = null;
  mePromise = null;
  await clearAppCaches();
  location.assign('/');
}

function formatCode(code: string): string {
  return code.length === 8 ? `${code.slice(0, 4)} ${code.slice(4)}` : code;
}

export const pairing = {
  /** Creates an 8-digit pairing code (valid 10 minutes) for signing in the installed app on iPhone. */
  createCode(): Promise<{ code: string; expiresAt: number }> {
    return request('/api/me/pair-code', { method: 'POST' });
  },
  /** Formats a code for display: `1234 5678`. */
  format: formatCode,
  /**
   * Creates a pairing code and shows it in a framework dialog with the localised instructions and
   * warning ("never read it out or send it to anyone") and the expiry time. Resolves with the
   * code once shown; rejects like `createCode()` (for example `rate_limited` with `retryAfter`).
   */
  async show(): Promise<{ code: string; expiresAt: number }> {
    const created = await pairing.createCode();
    const time = new Intl.DateTimeFormat(pageLocale(), { timeStyle: 'short' }).format(created.expiresAt);
    overlay('data-hk-pairing', (card, close) => {
      const heading = document.createElement('h1');
      heading.textContent = text('pair.codeHeading');
      const code = document.createElement('p');
      code.className = 'code';
      code.textContent = formatCode(created.code);
      const instructions = document.createElement('p');
      instructions.textContent = text('pair.instructions');
      const valid = document.createElement('p');
      valid.textContent = text('pair.validUntil', { time });
      const button = document.createElement('button');
      button.textContent = text('pair.close');
      button.addEventListener('click', close);
      card.append(heading, code, instructions, valid, button);
      queueMicrotask(() => button.focus());
    });
    return created;
  },
};

export type Platform = 'ios-safari' | 'ios-standalone' | 'android' | 'desktop' | 'in-app-browser' | 'other';

const IN_APP = /\bFBAN\b|\bFBAV\b|\bFB_IAB\b|\bInstagram\b|WhatsApp|\bLinkedInApp\b|\bGSA\/|\bLine\/|; wv\)/i;

export const install = {
  isStandalone(): boolean {
    if (typeof window === 'undefined') return false;
    const nav = navigator as Navigator & { standalone?: boolean };
    return nav.standalone === true || window.matchMedia?.('(display-mode: standalone)').matches === true;
  },
  platform(): Platform {
    if (typeof navigator === 'undefined') return 'other';
    const ua = navigator.userAgent;
    const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    if (IN_APP.test(ua)) return 'in-app-browser';
    if (ios) return install.isStandalone() ? 'ios-standalone' : 'ios-safari';
    if (/Android/.test(ua)) return 'android';
    if (/Windows|Macintosh|Linux|CrOS/.test(ua)) return 'desktop';
    return 'other';
  },
};

let watching = false;

/**
 * Reloads the page when it no longer fits the person: their assigned app or its version changed,
 * or the page now answers for another person (a different sign-in, or an admin's view-as that
 * started or ended). Checked on load and when the page becomes visible again (at most once a
 * minute), never in the middle of an interaction. Does nothing on pages not served by Housekey
 * (no `data-app`). Call it once at startup.
 */
export function onAppChange(): void {
  if (watching || typeof document === 'undefined') return;
  const script = document.querySelector<HTMLScriptElement>('script[data-app]');
  const appId = script?.dataset.app;
  const version = script?.dataset.version;
  if (!appId || !version) {
    console.info('housekey: onAppChange() is inactive because this page was not served by Housekey');
    return;
  }
  watching = true;
  let lastCheck = 0;
  const check = async () => {
    lastCheck = Date.now();
    const personBefore = pagePersonId;
    let current: Me;
    try {
      current = await me({ refresh: true });
    } catch {
      return;
    }
    const samePerson = personBefore === null || current.person.id === personBefore;
    if (samePerson && current.app?.id === appId && current.app.version === version) return;
    await clearAppCaches();
    location.reload();
  };
  void check();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastCheck >= APP_CHECK_INTERVAL_MS) void check();
  });
}
