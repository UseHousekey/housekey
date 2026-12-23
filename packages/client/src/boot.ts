// Served as /_hk/boot.js and inserted by the build before an app's first script, so it runs first.
import { catalogs, DEFAULT_LOCALE } from '@housekey/core/i18n';
import { STEPUP_STORAGE_KEY } from '@housekey/core/shared';
import { clearDeviceData } from './clear.js';
import { installStore, ownInstall, type BeforeInstallPromptEvent } from './install-store.js';
import { repairPush } from './push.js';

// Chrome and Edge send their install offer once, soon after load, which an app whose code loads
// later can miss. Kept here for install.prompt(), which works whether or not the browser showed its
// own install banner; an app that offers installing itself has that banner held back.
const install = installStore();
addEventListener('beforeinstallprompt', (event) => {
  if (ownInstall()) event.preventDefault();
  install.event = event as BeforeInstallPromptEvent;
});
addEventListener('appinstalled', () => {
  install.event = null;
  install.installed = true;
});

// An admin tab that navigates to an app must not carry the admin's step-up token into it. A page
// restored from the back/forward cache doesn't run this script again, hence the pageshow listener.
// (The server also refuses the token from any page but the admin page.)
function dropStepUpToken(): void {
  try {
    sessionStorage.removeItem(STEPUP_STORAGE_KEY);
  } catch {
    // Storage unavailable: then there is no token either.
  }
}
dropStepUpToken();
addEventListener('pageshow', (event) => {
  if (!event.persisted) return;
  dropStepUpToken();
  void leaveIfSignedOut();
});

/**
 * A page restored from the back/forward cache (Back after signing out, say) still shows what it
 * showed then: if the session has ended since, clear the device and go to the welcome page.
 */
async function leaveIfSignedOut(): Promise<void> {
  let res: Response;
  try {
    res = await fetch('/api/me', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
  } catch {
    return;
  }
  if (res.status !== 401) return;
  await clearDeviceData();
  location.replace('/');
}

const APP_ID = /^[a-z][a-z0-9-]{1,31}$/;

const script = document.currentScript as HTMLScriptElement | null;
const appId = script?.dataset.app;

const locale = document.querySelector('meta[name="hk-runtime"]')?.getAttribute('data-locale');
if (locale) {
  try {
    localStorage.setItem('hk.locale', locale);
  } catch {
    // Storage can be unavailable (private mode); the offline page then falls back to English.
  }
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((err: unknown) => {
    console.warn('housekey: service worker registration failed', err);
  });
}

// Not while an admin views as someone: the device is the admin's, and the server refuses the write anyway.
if (document.querySelector('meta[name="hk-runtime"]')?.getAttribute('data-view-as') !== '1') void repairPush();

// The app's base is /apps/<id>/; client routers (Blazor's NavigationManager) need the URL inside it.
if (appId && APP_ID.test(appId) && location.pathname === '/') {
  history.replaceState(history.state, '', `/apps/${appId}/${location.search}${location.hash}`);
}

function bannerText(key: 'viewAs.banner' | 'viewAs.backToAdmin', params: Record<string, string> = {}): string {
  const catalog = catalogs[locale ?? DEFAULT_LOCALE] ?? catalogs[DEFAULT_LOCALE]!;
  const template = catalog[key] ?? catalogs[DEFAULT_LOCALE]![key]!;
  return template.replace(/\{(\w+)\}/g, (m, name: string) => params[name] ?? m);
}

async function fetchMe(): Promise<{ person?: { name?: string }; viewAs?: unknown } | null> {
  try {
    const res = await fetch('/api/me', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    return res.ok ? ((await res.json()) as { person?: { name?: string }; viewAs?: unknown }) : null;
  } catch {
    return null;
  }
}

/**
 * While an admin views the app as someone, a banner says so and links to the admin section, where
 * the admin stops viewing (this tab itself can't end view-as). It lives in a
 * closed shadow root, out of reach of app CSS (not of app scripts, which could draw their own), and
 * is filled with `textContent` only. It pads `<body>` by its height so the page starts below it,
 * unless the app opts out with `<meta name="hk-banner" content="manual">`; either way the height is
 * in the `--hk-banner-height` CSS variable, for fixed or sticky elements. When view-as ends
 * elsewhere, the tab reloads as the admin.
 */
async function showViewAsBanner(): Promise<void> {
  const me = await fetchMe();
  if (!me?.viewAs || typeof me.person?.name !== 'string') return;
  const name = me.person.name;
  if (document.readyState === 'loading') await new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
  const host = document.createElement('div');
  host.setAttribute('data-hk-view-as', '');
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    .bar { position: fixed; top: 0; left: 0; right: 0; z-index: 2147483647; display: flex; align-items: center; gap: 0.75rem;
      padding: 0.5rem 1rem; background: #7c2d12; color: #fff; font: 600 1rem/1.4 system-ui, sans-serif; }
    span { flex: 1; overflow-wrap: anywhere; }
    a { border: 2px solid #fff; border-radius: 0.5rem; padding: 0.25rem 0.75rem; color: #fff; text-decoration: none; white-space: nowrap; }`;
  const bar = document.createElement('div');
  bar.className = 'bar';
  bar.setAttribute('role', 'status');
  const label = document.createElement('span');
  label.textContent = bannerText('viewAs.banner', { name });
  const back = document.createElement('a');
  back.href = '/admin/';
  back.textContent = bannerText('viewAs.backToAdmin');
  bar.append(label, back);
  root.append(style, bar);
  document.body.append(host);
  const manual = document.querySelector('meta[name="hk-banner"]')?.getAttribute('content') === 'manual';
  const basePadding = parseFloat(getComputedStyle(document.body).paddingTop) || 0;
  const setHeight = () => {
    const height = bar.getBoundingClientRect().height;
    document.documentElement.style.setProperty('--hk-banner-height', `${height}px`);
    if (!manual) document.body.style.paddingTop = `${basePadding + height}px`;
  };
  setHeight();
  new ResizeObserver(setHeight).observe(bar);

  const recheck = async () => {
    if (document.visibilityState !== 'visible') return;
    const current = await fetchMe();
    if (current && !current.viewAs) location.reload();
  };
  document.addEventListener('visibilitychange', () => void recheck());
  addEventListener('focus', () => void recheck());
}

if (document.querySelector('meta[name="hk-runtime"]')?.getAttribute('data-view-as') === '1') void showViewAsBanner();
