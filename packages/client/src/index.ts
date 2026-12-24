import type { MeResponse } from '@housekey/core';
import { catalogs, DEFAULT_LOCALE, type MessageKey } from '@housekey/core/i18n';
import { errorOfResponse, HousekeyError } from './error.js';
import { clearDeviceData, PERSON_KEY } from './clear.js';
import { installStore, ownInstall, type BeforeInstallPromptEvent } from './install-store.js';

export type { MeResponse };
export type Me = MeResponse;
export { HousekeyError };
export { push, type PushState } from './push.js';

/** `fetch` options plus `json`: a value sent as the JSON body (the method then defaults to POST). */
export type ApiInit = RequestInit & { json?: unknown };

/** Caches the service worker fills; cleared when the app changes (sign-out and a dead session clear every app cache). */
export const APP_CACHES = ['hk-pages', 'hk-apps'] as const;
const MODULE_PATTERN = /^[a-z][a-z0-9]{1,31}$/;
const APP_CHECK_INTERVAL_MS = 60_000;

let mePromise: Promise<Me> | null = null;
let meValue: Me | null = null;
/** The person this page was opened for; a different person later means the page is stale. */
let pagePersonId: string | null = null;
const meListeners = new Set<(value: Me) => void>();
/** Order of the `/api/me` requests sent and of the newest one applied, so a late older answer is ignored. */
let meSent = 0;
let meApplied = 0;
/**
 * Set once this page's session ended while it was open (revoked, or gone without this page signing
 * out): the page keeps showing the no-access screen. The `revoked` answer also removed the cookie,
 * so a later request would say `unauthenticated` and send the page on to `/`, losing the reason;
 * the live connection therefore stops retrying.
 */
let sessionEnded = false;
/** Set by `signOut()` on this page, which leaves for `/` itself. */
let signingOut = false;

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
    ol { margin: 0 0 1rem; padding-left: 1.5rem; }
    li + li { margin-top: 0.5rem; }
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
  const heading = card.querySelector?.('h1');
  if (heading) {
    heading.id = 'hk-dialog-heading';
    backdrop.setAttribute('aria-labelledby', heading.id);
  }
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
 * doesn't use `api()` (for example a Blazor `HttpClient` handler). On 401 `revoked` it shows the
 * no-access screen and clears what apps stored on the device (Cache Storage, `localStorage`,
 * `sessionStorage`, IndexedDB); on 401 `unauthenticated` it clears the same and goes to `/` (only on
 * pages served by Housekey, so a dev server neither loses its data nor reloads forever). A page
 * that was opened signed in treats `unauthenticated` as `revoked`: its session ended while it was
 * open, for example when another tab of the same browser got the dead cookie removed first, and the
 * no-access screen stays. It waits at most a few seconds for the clearing. `body` is the parsed
 * error body.
 */
export async function handleStatus(status: number, body?: { error?: unknown } | null): Promise<void> {
  if (status !== 401) return;
  const endedWhileOpen = body?.error === 'unauthenticated' && pagePersonId !== null && !signingOut;
  if (body?.error === 'revoked' || endedWhileOpen) {
    meValue = null;
    mePromise = null;
    if (!sessionEnded) showNoAccess();
    sessionEnded = true;
    liveStop();
    await clearDeviceData();
  } else if (body?.error === 'unauthenticated' && !sessionEnded && servedByHousekey()) {
    meValue = null;
    mePromise = null;
    await clearDeviceData();
    // replace: Back must not bring the signed-out page back from the back/forward cache.
    location.replace('/');
  }
}

async function errorFrom(res: Response): Promise<HousekeyError> {
  const { error, body } = await errorOfResponse(res);
  await handleStatus(res.status, body);
  return error;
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

/**
 * Clears what the device holds of an earlier person when `me()` answers for someone else: a join or
 * pairing on a signed-in device, or a join sent before the join page's own clearing ran. True when
 * the page reloads, so app code that read storage before `me()` answered starts again clean.
 */
async function clearForAnotherPerson(personId: string): Promise<boolean> {
  let stored: string | null;
  try {
    stored = localStorage.getItem(PERSON_KEY);
  } catch {
    return false;
  }
  if (stored === personId) return false;
  // Nothing stored: a device whose data was cleared (that removes the key) or never held any.
  if (stored !== null) await clearDeviceData();
  try {
    localStorage.setItem(PERSON_KEY, personId);
    if (stored === null || localStorage.getItem(PERSON_KEY) !== personId || !servedByHousekey()) return false;
  } catch {
    return false;
  }
  location.reload();
  return true;
}

/**
 * Who is signed in. Cached per page; `{ refresh: true }` fetches again. When it answers for another
 * person than the one whose data the device holds, it clears that data first and reloads the page;
 * when it answers for another person than the one the page was opened for (such as view-as started
 * in another tab), it clears the app caches and reloads.
 */
export function me(opts: { refresh?: boolean } = {}): Promise<Me> {
  if (!mePromise || opts.refresh) {
    const order = ++meSent;
    const pending = request<Me>('/api/me').then(
      async (value) => {
        // During view-as the device stays the admin's, whoever is shown.
        if (!value.viewAs && (await clearForAnotherPerson(value.person.id))) return new Promise<Me>(() => {});
        if (order < meApplied) return meValue ?? value;
        // Another person behind the session (view-as started or ended in another tab, or another
        // sign-in): the page was built for someone else, so it starts again rather than carry on.
        if (pagePersonId !== null && value.person.id !== pagePersonId && servedByHousekey()) {
          await clearAppCaches();
          location.reload();
          return new Promise<Me>(() => {});
        }
        meApplied = order;
        const before = meValue;
        meValue = value;
        pagePersonId ??= value.person.id;
        if (before && before.person.id === value.person.id && JSON.stringify(before) !== JSON.stringify(value)) {
          for (const fn of [...meListeners]) {
            try {
              fn(value);
            } catch (err) {
              console.error('housekey: an onMeChange listener failed', err);
            }
          }
        }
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

/**
 * Calls `fn` with the new answer whenever `me()` answers differently than before for the same person:
 * a role, a permission, a setting, the name or the app changed. Another person is never reported:
 * the page reloads then (see `me()`). While a listener is registered, the
 * page keeps its live connection open even without a topic, so the admin's change reaches it within
 * about a second (the page fetches `/api/me` again after the server reconnects it), also for a person
 * who had no permissions yet. Returns a function that stops it.
 */
export function onMeChange(fn: (value: Me) => void): () => void {
  const own = (value: Me) => fn(value);
  meListeners.add(own);
  if (typeof WebSocket !== 'undefined') liveConnect();
  return () => {
    if (meListeners.delete(own)) liveRelease();
  };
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
 * Signs this device out, clears what apps stored on it (as `handleStatus` does for a revoked
 * session, waiting at most a few seconds) and goes to `/`. Rejects without changing anything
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
  if (!res.ok && res.status !== 401) throw (await errorOfResponse(res)).error;
  signingOut = true;
  meValue = null;
  mePromise = null;
  await clearDeviceData();
  location.replace('/');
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

/**
 * How this browser can add the app to the home screen: `prompt` (the browser's own dialog, through
 * `install.prompt()`), `instructions` (only by hand, see `install.showSteps()`), `installed`
 * (running as the installed app, or installed on this page) or `none`.
 */
export type InstallState = 'prompt' | 'instructions' | 'installed' | 'none';

const IN_APP = /\bFBAN\b|\bFBAV\b|\bFB_IAB\b|\bInstagram\b|WhatsApp|\bLinkedInApp\b|\bGSA\/|\bLine\/|; wv\)/i;
/** Browsers on iPhone and iPad other than Safari; they can add to the home screen from iOS 16.4. */
const IOS_OTHER_BROWSER = /CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/;

/** Which manual steps fit this browser, or null where there are none. */
function installSteps(): 'ios-safari' | 'ios-other' | 'android-firefox' | null {
  const platform = install.platform();
  const ua = navigator.userAgent;
  if (platform === 'ios-safari') {
    if (!IOS_OTHER_BROWSER.test(ua)) return 'ios-safari';
    const version = / OS (\d+)_(\d+)/.exec(ua);
    // iPadOS sends a Mac User-Agent without its version, and is recent enough when it does.
    return !version || Number(version[1]) > 16 || (Number(version[1]) === 16 && Number(version[2]) >= 4) ? 'ios-other' : null;
  }
  if (platform === 'android' && /Firefox\//.test(ua)) return 'android-firefox';
  return null;
}

/** Resolves the open `showSteps()` dialog's promise. */
let stepsShown: (() => void) | null = null;

const installListeners = new Map<(state: InstallState) => void, InstallState>();

function installChanged(): void {
  for (const [fn, before] of installListeners) {
    const now = install.can();
    if (now === before) continue;
    installListeners.set(fn, now);
    try {
      fn(now);
    } catch (err) {
      console.error('housekey: an install listener failed', err);
    }
  }
}

// /_hk/boot.js keeps an offer that came before this toolkit loaded; these catch later ones, also on
// pages without the boot script.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('beforeinstallprompt', (event) => {
    if (ownInstall()) event.preventDefault();
    installStore().event = event as BeforeInstallPromptEvent;
    installChanged();
  });
  window.addEventListener('appinstalled', () => {
    Object.assign(installStore(), { event: null, installed: true });
    installChanged();
  });
  window.matchMedia?.('(display-mode: standalone)').addEventListener?.('change', installChanged);
}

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
  /**
   * How this browser can add the app to the home screen. `prompt` where the browser offered it
   * (Chrome, Edge, Samsung Internet); `instructions` in Safari and other browsers on iPhone and
   * iPad (from iOS 16.4) and in Firefox on Android; `installed` in the installed app or after
   * installing on this page; `none` in the browsers built into other apps (Instagram, WhatsApp,
   * ...), on desktops without the browser's offer, and where the app is probably installed already.
   */
  can(): InstallState {
    if (typeof navigator === 'undefined') return 'none';
    if (install.isStandalone() || installStore().installed) return 'installed';
    if (install.platform() === 'in-app-browser') return 'none';
    if (installStore().event) return 'prompt';
    return installSteps() ? 'instructions' : 'none';
  },
  /**
   * Shows the browser's own install dialog; call it from a tap. Resolves with the person's answer.
   * The browser's offer works once, so `can()` changes afterwards. Rejects with a `HousekeyError`
   * `install_unavailable` (status 0) when `can()` isn't `'prompt'` or the browser refuses, for
   * example when not called from a tap (the offer is then kept for the next try).
   */
  async prompt(): Promise<'accepted' | 'dismissed'> {
    const store = installStore();
    const event = store.event;
    if (!event || install.can() !== 'prompt') throw new HousekeyError(0, 'install_unavailable', 'The browser has not offered installing; check install.can() first');
    store.event = null;
    try {
      try {
        await event.prompt();
      } catch (err) {
        // Refused because the call didn't come from a tap: the offer wasn't used and still works from one.
        if ((err as { name?: unknown } | null)?.name === 'NotAllowedError') store.event = event;
        throw new HousekeyError(0, 'install_unavailable', err instanceof Error ? err.message : 'The browser refused to show its install dialog');
      }
      const { outcome } = await event.userChoice;
      if (outcome === 'accepted') store.installed = true;
      return outcome;
    } finally {
      installChanged();
    }
  },
  /** Calls `fn` with the new state whenever `can()` changes. Returns a function that stops it. */
  onChange(fn: (state: InstallState) => void): () => void {
    const own = (state: InstallState) => fn(state);
    installListeners.set(own, install.can());
    return () => void installListeners.delete(own);
  },
  /**
   * Shows how to add the app to the home screen in a framework dialog, in the instance language:
   * on iPhone and iPad the Share menu's steps. Resolves when the person closes it, or when another
   * `showSteps()` call replaces it.
   */
  showSteps(): Promise<void> {
    const steps = typeof navigator === 'undefined' ? null : installSteps();
    const keys: MessageKey[] =
      steps === 'ios-safari'
        ? ['install.iosShare', 'install.iosAdd', 'install.iosConfirm']
        : steps === 'ios-other'
          ? ['install.iosOtherShare', 'install.iosAdd', 'install.iosConfirm']
          : steps === 'android-firefox'
            ? ['install.androidMenu', 'install.androidAdd']
            : ['install.generic'];
    return new Promise((resolve) => {
      stepsShown?.();
      const done = () => {
        if (stepsShown === done) stepsShown = null;
        resolve();
      };
      stepsShown = done;
      overlay('data-hk-install', (card, close) => {
        const heading = document.createElement('h1');
        heading.textContent = text('install.heading');
        const list = document.createElement('ol');
        for (const key of keys) {
          const item = document.createElement('li');
          item.textContent = text(key);
          list.append(item);
        }
        card.append(heading, list);
        const button = document.createElement('button');
        button.textContent = text('install.close');
        button.addEventListener('click', () => {
          close();
          done();
        });
        card.append(button);
        queueMicrotask(() => button.focus());
      });
    });
  },
};

let watching = false;

/**
 * Reloads the page when it no longer fits the person: their app or its version changed,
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

/** The state of a live subscription. */
export type LiveStatus = 'connecting' | 'live' | 'offline' | 'forbidden';

/** What a live subscription calls; every handler is optional. */
export interface LiveHandlers {
  /** After every (re)connect, before the kept values: clear what you hold for the topic. */
  reset?(): void;
  /** A message: an event, or a kept value with its `key`. */
  message?(data: unknown, key?: string): void;
  /** The kept value for `key` is gone. */
  forget?(key: string): void;
  status?(status: LiveStatus): void;
}

const LIVE_URL = '/api/hk/live';
const LIVE_PING_MS = 30_000;
/** How long a ping may go unanswered before the socket counts as dead. */
const LIVE_PONG_MS = 10_000;
/** The same, for the ping sent when the page becomes visible: a phone back from the background often holds a dead socket. */
const LIVE_VISIBLE_PONG_MS = 5_000;
/** A socket closed sooner than this after opening doesn't count as a working connection. */
const LIVE_STABLE_MS = 5_000;
/** Refused upgrades in a row after which the page waits until it is shown again. */
const LIVE_MAX_REFUSED = 5;
const LIVE_MAX_DELAY_MS = 30_000;
const LIVE_MAX_TOPICS = 32;
const LIVE_RECONNECT = 4000;
const LIVE_UNAUTHORIZED = 4401;
const LIVE_TOO_MANY = 4429;

interface LiveTopicState {
  handlers: Set<LiveHandlers>;
  /** Kept values received since the last reset marker, replayed to a handler that joins later. */
  kept: Map<string, unknown>;
  status: LiveStatus;
}

type LiveFrame = { topic?: unknown; reset?: unknown; key?: unknown; data?: unknown; forget?: unknown; error?: unknown };

const liveTopics = new Map<string, LiveTopicState>();
let liveSocket: WebSocket | null = null;
let liveOpen = false;
let liveOpenedAt = 0;
/** Whether a socket of this page opened before, so the next one is a reconnect. */
let liveWasOpen = false;
/** Whether the current socket received a frame, which a socket the server refuses never does. */
let liveHeard = false;
/** The token of the latest reset this page was sent away with; the next upgrade carries it. */
let liveResetToken: string | null = null;
let liveAttempts = 0;
let liveRefused = 0;
let liveRetry: ReturnType<typeof setTimeout> | null = null;
let livePing: ReturnType<typeof setInterval> | null = null;
let livePong: ReturnType<typeof setTimeout> | null = null;
let liveVisibility = false;
const liveWarned = new Set<string>();
const livePending = { subscribe: new Set<string>(), unsubscribe: new Set<string>(), queued: false };

function liveWarn(id: string, message: string): void {
  if (liveWarned.has(id)) return;
  liveWarned.add(id);
  console.warn(`housekey: live: ${message}`);
}

function liveCall<K extends keyof LiveHandlers>(state: LiveTopicState, name: K, ...args: Parameters<NonNullable<LiveHandlers[K]>>): void {
  for (const handlers of [...state.handlers]) {
    try {
      (handlers[name] as ((...a: unknown[]) => void) | undefined)?.(...args);
    } catch (err) {
      console.error('housekey: a live handler failed', err);
    }
  }
}

function liveSetStatus(state: LiveTopicState, status: LiveStatus): void {
  if (state.status === status) return;
  state.status = status;
  liveCall(state, 'status', status);
}

function liveSend(frame: string): void {
  if (liveSocket && liveOpen) liveSocket.send(frame);
}

/** Queues a change of subscriptions; all changes of one task go out as at most two frames, as the server limits frames per socket. */
function liveQueue(kind: 'subscribe' | 'unsubscribe', topic: string): void {
  if (!liveSocket || !liveOpen) return;
  if (kind === 'unsubscribe' && livePending.subscribe.delete(topic)) return;
  livePending[kind].add(topic);
  if (livePending.queued) return;
  livePending.queued = true;
  queueMicrotask(() => {
    livePending.queued = false;
    // Unsubscribe first, so a topic dropped and taken again in one task is replayed.
    for (const kind of ['unsubscribe', 'subscribe'] as const) {
      if (livePending[kind].size > 0) liveSend(JSON.stringify({ [kind]: [...livePending[kind]] }));
      livePending[kind].clear();
    }
  });
}

function liveClearTimers(): void {
  if (liveRetry) clearTimeout(liveRetry);
  if (livePing) clearInterval(livePing);
  if (livePong) clearTimeout(livePong);
  liveRetry = livePing = livePong = null;
  livePending.subscribe.clear();
  livePending.unsubscribe.clear();
}

function liveAwaitPong(socket: WebSocket, ms: number): void {
  livePong ??= setTimeout(() => {
    livePong = null;
    if (liveSocket !== socket) return;
    // close() waits for the closing handshake, which a dead connection never answers: let go now.
    socket.close();
    liveClosed(socket, 1006);
  }, ms);
}

/** A socket is kept while the page has a topic or someone listens for changes of `me()`. */
function liveWanted(): boolean {
  return liveTopics.size > 0 || meListeners.size > 0;
}

function liveStop(): void {
  liveClearTimers();
  const socket = liveSocket;
  liveSocket = null;
  liveOpen = false;
  for (const state of liveTopics.values()) if (state.status !== 'forbidden') liveSetStatus(state, 'offline');
  socket?.close(1000);
}

function liveRelease(): void {
  if (liveWanted()) return;
  liveClearTimers();
  const socket = liveSocket;
  liveSocket = null;
  liveOpen = false;
  liveAttempts = 0;
  liveRefused = 0;
  socket?.close(1000);
}

function liveConnect(): void {
  liveClearTimers();
  if (sessionEnded || !liveWanted() || liveSocket) return;
  for (const state of liveTopics.values()) if (state.status !== 'forbidden') liveSetStatus(state, 'connecting');
  const url = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${LIVE_URL}${liveResetToken ? `?reset=${liveResetToken}` : ''}`;
  let socket: WebSocket;
  try {
    socket = new WebSocket(url);
  } catch {
    liveScheduleRetry(false);
    return;
  }
  liveSocket = socket;
  liveOpen = false;
  liveHeard = false;
  // A change made after me() answered but before this socket's check is reported by no reset.
  const meBefore = meValue !== null;
  socket.addEventListener('open', () => {
    if (liveSocket !== socket) return;
    liveOpen = true;
    liveOpenedAt = Date.now();
    liveRefused = 0;
    // A reconnect may follow an access change (the server closes every socket after an admin write)
    // or a time offline, in which the person's roles may have changed.
    if ((liveWasOpen || meBefore) && meListeners.size > 0) void me({ refresh: true }).catch(() => {});
    liveWasOpen = true;
    const topics = [...liveTopics.keys()];
    if (topics.length > 0) socket.send(JSON.stringify({ subscribe: topics }));
    livePing = setInterval(() => {
      liveSend('ping');
      liveAwaitPong(socket, LIVE_PONG_MS);
    }, LIVE_PING_MS);
  });
  socket.addEventListener('message', (event: MessageEvent) => {
    if (liveSocket !== socket) return;
    if (livePong) clearTimeout(livePong);
    livePong = null;
    if (event.data === 'pong' || typeof event.data !== 'string') return;
    liveHeard = true;
    liveResetToken = null;
    let frame: LiveFrame;
    try {
      frame = JSON.parse(event.data) as LiveFrame;
    } catch {
      return;
    }
    const state = typeof frame.topic === 'string' ? liveTopics.get(frame.topic) : undefined;
    if (!state) return;
    if (frame.reset === true) {
      state.kept.clear();
      liveCall(state, 'reset');
      liveSetStatus(state, 'live');
    } else if (typeof frame.forget === 'string') {
      state.kept.delete(frame.forget);
      liveCall(state, 'forget', frame.forget);
    } else if (frame.error !== undefined) {
      if (frame.error !== 'forbidden') console.warn(`housekey: live topic ${String(frame.topic)}: ${String(frame.error)}`);
      liveSetStatus(state, 'forbidden');
    } else if ('data' in frame) {
      if (typeof frame.key === 'string') {
        state.kept.set(frame.key, frame.data);
        liveCall(state, 'message', frame.data, frame.key);
      } else {
        liveCall(state, 'message', frame.data);
      }
    }
  });
  socket.addEventListener('close', (event: CloseEvent) => liveClosed(socket, event.code, event.reason));
  if (!liveVisibility && typeof document !== 'undefined') {
    liveVisibility = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !liveWanted()) return;
      if (liveSocket) {
        if (liveOpen) {
          liveSend('ping');
          liveAwaitPong(liveSocket, LIVE_VISIBLE_PONG_MS);
        }
        return;
      }
      liveAttempts = 0;
      liveRefused = 0;
      liveConnect();
    });
  }
}

function liveClosed(socket: WebSocket, code: number, reason = ''): void {
  if (liveSocket !== socket) return;
  const opened = liveOpen;
  const stable = opened && Date.now() - liveOpenedAt >= LIVE_STABLE_MS;
  const token = code === LIVE_RECONNECT ? /^reconnect ([0-9a-f]{32})$/.exec(reason)?.[1] : undefined;
  if (token) liveResetToken = token;
  liveSocket = null;
  liveOpen = false;
  liveClearTimers();
  for (const state of liveTopics.values()) if (state.status !== 'forbidden') liveSetStatus(state, 'offline');
  if (!liveWanted()) return;
  if (stable) liveAttempts = 0;
  // Only a connection that worked for a while, or one the server let in and then reset for an access
  // change, reconnects at once, so a server that keeps closing fresh sockets gets the backoff. The
  // reset's token lets the next upgrade in, even within the server's margin after the reset. A
  // socket without topics is never sent a frame, so for it having opened is what counts; a refusal
  // also carries the latest token, which lets the next upgrade in, so this can't loop either.
  if (code === LIVE_RECONNECT && (stable || (token !== undefined && (liveHeard || (opened && liveTopics.size === 0))))) {
    liveConnect();
    return;
  }
  if (code === LIVE_TOO_MANY) liveWarn('too-many', 'the server refused this page: too many open tabs, topics or frames for this device');
  // The browser hides the status of a refused upgrade; me() runs the usual 401 handling if the session is gone.
  if (code === LIVE_UNAUTHORIZED || !opened) void me({ refresh: true }).catch(() => {});
  if (!opened && ++liveRefused >= LIVE_MAX_REFUSED) {
    liveWarn('refused', `the server refused the connection ${LIVE_MAX_REFUSED} times in a row (see its log); trying again when the page is shown again`);
    return;
  }
  liveScheduleRetry(code === LIVE_TOO_MANY);
}

function liveScheduleRetry(slow: boolean): void {
  if (liveRetry) clearTimeout(liveRetry);
  const base = slow ? LIVE_MAX_DELAY_MS : Math.min(LIVE_MAX_DELAY_MS, 1000 * 2 ** liveAttempts);
  liveAttempts++;
  // Spread over the second half of the wait, so the devices of a household don't all return at once.
  liveRetry = setTimeout(liveConnect, base / 2 + Math.random() * (base / 2));
}

export const live = {
  /**
   * Subscribes to a module's live topic. The page shares one WebSocket for all subscriptions,
   * opened on the first and closed after the last `stop()` (kept while an `onMeChange()` listener
   * is registered); it reconnects by itself, at once when the page becomes visible again. After
   * every (re)connect the topic starts with `reset()`, then every kept value as `message(data, key)`.
   * Returns `stop()`, which may be called more than once.
   */
  subscribe(topic: string, handlers: LiveHandlers = {}): () => void {
    if (typeof topic !== 'string' || topic === '') throw new TypeError('topic must be a non-empty string');
    let state = liveTopics.get(topic);
    if (!state) {
      if (liveTopics.size >= LIVE_MAX_TOPICS) throw new RangeError(`a page can subscribe to at most ${LIVE_MAX_TOPICS} topics`);
      state = { handlers: new Set(), kept: new Map(), status: liveSocket ? 'connecting' : 'offline' };
      liveTopics.set(topic, state);
      liveQueue('subscribe', topic);
    }
    const own = { ...handlers };
    state.handlers.add(own);
    const current = state;
    if (current.status === 'live') {
      try {
        own.reset?.();
        for (const [key, data] of current.kept) own.message?.(data, key);
      } catch (err) {
        console.error('housekey: a live handler failed', err);
      }
    }
    if (liveSocket || sessionEnded) own.status?.(current.status);
    else liveConnect();
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      current.handlers.delete(own);
      if (current.handlers.size > 0 || liveTopics.get(topic) !== current) return;
      liveTopics.delete(topic);
      liveQueue('unsubscribe', topic);
      liveRelease();
    };
  },
};
