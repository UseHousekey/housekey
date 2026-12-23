// Framework service worker (/sw.js, scope /). The Housekey build fills in self.__WB_MANIFEST with the files under /_hk/ and their content hashes.
import { clientsClaim, type WorkboxPlugin } from 'workbox-core';
import { ExpirationPlugin } from 'workbox-expiration';
import { matchPrecache, precacheAndRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { NetworkFirst } from 'workbox-strategies';
import { catalogs, DEFAULT_LOCALE } from '@housekey/core/i18n';
import { clickTarget, isAppWindow, readNotification } from './notification';

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<string | { url: string; revision: string | null }> };

const OFFLINE_PAGE = '/_hk/offline.html';
const PAGES_CACHE = 'hk-pages';

self.skipWaiting();
clientsClaim();

const neverCached = (path: string) =>
  path.startsWith('/api/') ||
  path === '/admin' ||
  path.startsWith('/admin/') ||
  path.startsWith('/join/') ||
  path === '/pair' ||
  path === '/setup' ||
  path.startsWith('/manifest/');
// Registered before Workbox's listeners. These requests still start the worker and reach this
// handler, which stops Workbox from seeing them and answers nothing, so the browser fetches them
// itself: they are never cached and navigations keep their real Fetch Metadata (the admin page is
// only served to top-level navigations, which a re-issued fetch from here would not look like).
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && neverCached(url.pathname)) event.stopImmediatePropagation();
});

precacheAndRoute(self.__WB_MANIFEST);

const APP_PATH = /^\/apps\/([a-z][a-z0-9-]{1,31})\//;

/**
 * Every path of an app serves the same document, so the page cache keeps one entry per app plus `/`
 * and ignores the query; otherwise any site could grow it by linking to fresh URLs. Only app
 * documents are stored: framework pages (welcome, no access) carry the person's name, and view-as
 * pages show someone else's data.
 */
const appPagesOnly: WorkboxPlugin = {
  cacheKeyWillBeUsed: async ({ request }) => {
    const url = new URL(request.url);
    const id = APP_PATH.exec(url.pathname)?.[1];
    if (id) return new Request(`${url.origin}/apps/${id}/`);
    if (url.pathname === '/') return new Request(`${url.origin}/`);
    return request;
  },
  cacheWillUpdate: async ({ response }) =>
    response.status === 200 && response.headers.has('X-Hk-App') && response.headers.get('X-Hk-View-As') !== '1' ? response : null,
};
const pages = new NetworkFirst({ cacheName: PAGES_CACHE, networkTimeoutSeconds: 4, plugins: [appPagesOnly] });

const isAppPage = (path: string) => path === '/' || path.startsWith('/apps/');

/** Offline fallback for an app path never visited: the cached `/` document, if it serves that app. */
async function cachedRootFor(path: string): Promise<Response | undefined> {
  const id = APP_PATH.exec(path)?.[1];
  if (!id) return undefined;
  const root = await (await caches.open(PAGES_CACHE)).match('/');
  return root?.headers.get('X-Hk-App') === id ? root : undefined;
}

registerRoute(
  ({ request, url, sameOrigin }) => sameOrigin && request.mode === 'navigate' && isAppPage(url.pathname),
  async (options) => {
    try {
      return await pages.handle(options);
    } catch {
      return (await cachedRootFor(options.url.pathname)) ?? (await matchPrecache(OFFLINE_PAGE)) ?? Response.error();
    }
  },
);

registerRoute(
  ({ request, url, sameOrigin }) => sameOrigin && request.mode !== 'navigate' && url.pathname.startsWith('/apps/'),
  new NetworkFirst({
    cacheName: 'hk-apps',
    networkTimeoutSeconds: 4,
    plugins: [new ExpirationPlugin({ maxEntries: 500, purgeOnQuotaError: true })],
  }),
);

function genericText(): { title: string; body: string } {
  const language = (self.navigator.language || DEFAULT_LOCALE).toLowerCase().split('-')[0]!;
  const catalog = catalogs[language] ?? catalogs[DEFAULT_LOCALE]!;
  return { title: catalog['push.genericTitle']!, body: catalog['push.genericBody']! };
}

self.addEventListener('push', (event) => {
  let text: string | null = null;
  try {
    text = event.data?.text() ?? null;
  } catch {
    // Undecodable data still gets a notification below.
  }
  const shown = readNotification(text, self.location.origin);
  const options: NotificationOptions = shown
    ? {
        body: shown.body,
        data: { url: shown.url },
        // A newer notification with the same tag replaces the old one, and still alerts.
        ...(shown.tag ? ({ tag: shown.tag, renotify: true } as NotificationOptions) : {}),
        ...(shown.icon ? { icon: shown.icon } : {}),
      }
    : { body: genericText().body, data: { url: `${self.location.origin}/` } };
  event.waitUntil(self.registration.showNotification(shown?.title ?? genericText().title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = clickTarget(event.notification.data, self.location.origin);
  event.waitUntil(openWindow(target));
});

/** Focuses an open app window of the instance and shows `target` in it, or opens a new one. */
async function openWindow(target: string): Promise<void> {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const open = windows.find((w) => isAppWindow(w.url, self.location.origin));
  if (open) {
    const focused = await open.focus().catch(() => open);
    if (focused.url === target) return;
    // navigate() only works on a window this worker controls.
    const navigated = await focused.navigate(target).catch(() => null);
    if (navigated) return;
  }
  await self.clients.openWindow(target);
}
