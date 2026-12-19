import type { MeResponse } from '@housekey/core';
import { catalogs, DEFAULT_LOCALE } from '@housekey/core/i18n';

export type Me = MeResponse;

/** Error thrown by the toolkit. `status` is the HTTP status, 0 for network failures and `not_ready`. */
export class HousekeyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'HousekeyError';
  }
}

export type ApiInit = RequestInit & { json?: unknown };

/** Caches the service worker fills; cleared on sign-out, revocation and app changes. */
export const APP_CACHES = ['hk-pages', 'hk-apps'] as const;
const MODULE_PATTERN = /^[a-z][a-z0-9]{1,31}$/;
const APP_CHECK_INTERVAL_MS = 60_000;

let mePromise: Promise<Me> | null = null;
let meValue: Me | null = null;

export async function clearAppCaches(): Promise<void> {
  if (typeof caches === 'undefined') return;
  await Promise.all(APP_CACHES.map((name) => caches.delete(name).catch(() => false)));
}

function pageLocale(): string {
  const meta = typeof document === 'undefined' ? null : document.querySelector('meta[name="hk-runtime"]');
  return meValue?.locale ?? meta?.getAttribute('data-locale') ?? DEFAULT_LOCALE;
}

function text(key: 'noAccess.heading' | 'noAccess.body' | 'noAccess.button'): string {
  return catalogs[pageLocale()]?.[key] ?? catalogs[DEFAULT_LOCALE]![key]!;
}

/** Framework "no access" screen, drawn over the app in a closed shadow root. */
function showNoAccess(): void {
  if (typeof document === 'undefined' || document.querySelector('[data-hk-no-access]')) return;
  const host = document.createElement('div');
  host.setAttribute('data-hk-no-access', '');
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    .backdrop { position: fixed; inset: 0; z-index: 2147483647; display: flex; align-items: center; justify-content: center;
      padding: 1.5rem; background: rgb(0 0 0 / 0.6); font: 1.125rem/1.5 system-ui, sans-serif; }
    .card { max-width: 24rem; padding: 2rem 1.5rem; border-radius: 1rem; background: #fff; color: #1c1917; }
    h1 { margin: 0 0 1rem; font-size: 1.5rem; }
    button { width: 100%; min-height: 3rem; margin-top: 1rem; border: 0; border-radius: 0.75rem; background: #2554d9; color: #fff; font: inherit; }`;
  const backdrop = document.createElement('div');
  backdrop.className = 'backdrop';
  backdrop.setAttribute('role', 'alertdialog');
  const card = document.createElement('div');
  card.className = 'card';
  const heading = document.createElement('h1');
  heading.textContent = text('noAccess.heading');
  const body = document.createElement('p');
  body.textContent = text('noAccess.body');
  const button = document.createElement('button');
  button.textContent = text('noAccess.button');
  button.addEventListener('click', () => location.assign('/'));
  card.append(heading, body, button);
  backdrop.append(card);
  root.append(style, backdrop);
  document.body.append(host);
}

async function request<T>(url: string, init: ApiInit = {}): Promise<T> {
  const { json, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');
  let body = rest.body;
  if (json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(json);
  }
  let res: Response;
  try {
    res = await fetch(url, { ...rest, headers, body, credentials: 'same-origin' });
  } catch (err) {
    throw new HousekeyError(0, 'network', err instanceof Error ? err.message : undefined);
  }
  if (res.ok) {
    if (res.status === 204) return undefined as T;
    try {
      return (await res.json()) as T;
    } catch {
      throw new HousekeyError(res.status, 'invalid_response', 'Response is not JSON');
    }
  }
  let code = 'http_error';
  let message: string | undefined;
  try {
    const data = (await res.json()) as { error?: unknown; message?: unknown };
    if (typeof data.error === 'string') code = data.error;
    if (typeof data.message === 'string') message = data.message;
  } catch {
    // Not a framework error body; keep the generic code.
  }
  if (res.status === 401 && code === 'revoked') {
    meValue = null;
    mePromise = null;
    await clearAppCaches();
    showNoAccess();
  } else if (res.status === 401 && code === 'unauthenticated') {
    location.assign('/');
  }
  throw new HousekeyError(res.status, code, message);
}

/** Who is signed in. Cached per page; `{ refresh: true }` fetches again. */
export function me(opts: { refresh?: boolean } = {}): Promise<Me> {
  if (!mePromise || opts.refresh) {
    const pending = request<Me>('/api/me').then(
      (value) => {
        meValue = value;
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

/** Whether the signed-in person has a permission. Throws `not_ready` until `me()` has resolved. */
export function can(permission: string): boolean {
  if (!meValue) throw new HousekeyError(0, 'not_ready', 'Call and await me() before can()');
  return meValue.permissions.includes(permission);
}

/**
 * Calls a module API: `/api/<module><path>`, where `path` is `""` or starts with `/`. Sends `json`
 * as a JSON body and returns the parsed JSON response, or `undefined` for 204.
 */
export function api<T = unknown>(module: string, path = '', init: ApiInit = {}): Promise<T> {
  if (!MODULE_PATTERN.test(module)) throw new TypeError(`Invalid module id "${module}"`);
  if (path !== '' && !path.startsWith('/')) throw new TypeError('path must be "" or start with "/"');
  return request<T>(`/api/${module}${path}`, init);
}

/**
 * Signs this device out, clears the app caches and goes to `/`. While the admin views the app as
 * someone it throws a `HousekeyError` with code `view_as_read_only` and changes nothing: the
 * device is the admin's, and only the admin section ends view-as.
 */
export async function signOut(): Promise<void> {
  let res: Response | null = null;
  try {
    res = await fetch('/api/me/signout', { method: 'POST', credentials: 'same-origin' });
  } catch {
    // Offline: still clear local state.
  }
  if (res?.status === 403) {
    const data = (await res.json().catch(() => null)) as { error?: unknown; message?: unknown } | null;
    if (data?.error === 'view_as_read_only') {
      throw new HousekeyError(403, 'view_as_read_only', typeof data.message === 'string' ? data.message : undefined);
    }
  }
  meValue = null;
  mePromise = null;
  await clearAppCaches();
  location.assign('/');
}

export const pairing = {
  /** Creates an 8-digit pairing code (valid 10 minutes) for signing in the installed app on iPhone. */
  createCode(): Promise<{ code: string; expiresAt: number }> {
    return request('/api/me/pair-code', { method: 'POST' });
  },
  /** Formats a code for display: `1234 5678`. */
  format(code: string): string {
    return code.length === 8 ? `${code.slice(0, 4)} ${code.slice(4)}` : code;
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
 * Reloads the page when the person's assigned app or its version no longer matches this document:
 * checked on load and when the page becomes visible again (at most once a minute), never in the
 * middle of an interaction. Does nothing on pages not served by Housekey (no `data-app`).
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
    let current: Me;
    try {
      current = await me({ refresh: true });
    } catch {
      return;
    }
    if (current.app?.id === appId && current.app.version === version) return;
    await clearAppCaches();
    location.reload();
  };
  void check();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastCheck >= APP_CHECK_INTERVAL_MS) void check();
  });
}
