// Framework service worker (/sw.js, scope /). The Housekey build fills in self.__WB_MANIFEST with the files under /_hk/ and their content hashes.
import { clientsClaim, type WorkboxPlugin } from 'workbox-core';
import { ExpirationPlugin } from 'workbox-expiration';
import { matchPrecache, precacheAndRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { NetworkFirst } from 'workbox-strategies';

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
// Registered before Workbox's listeners: these requests skip the service worker entirely, so they are
// never cached and navigations keep their real Fetch Metadata (the admin page is only served to
// top-level navigations, which a re-issued fetch from here would not look like).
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
