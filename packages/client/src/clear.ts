/**
 * The service worker's own database: when it stored which app files, for expiring them. It holds no
 * person's data, and the worker keeps it open, so a delete would only wait for the worker to stop.
 */
const WORKER_DATABASE = 'workbox-expiration';
/** The instance language, which the offline page reads; it belongs to the instance, not to a person. */
const LOCALE_KEY = 'hk.locale';
/** `localStorage` key of the person whose data the device holds; see `checkDevicePerson()` in the toolkit. */
export const PERSON_KEY = 'hk.person';
/** Clearing never holds up what comes next for longer than this; a step still running finishes on its own. */
export const CLEAR_WAIT_MS = 3000;

/**
 * Workbox's precache, as its service worker names it: framework files only, the same for every
 * visitor, and the offline page lives there.
 */
function precacheName(): string {
  return `workbox-precache-v2-${location.origin}/`;
}

function clearWebStorage(): void {
  try {
    const locale = localStorage.getItem(LOCALE_KEY);
    localStorage.clear();
    if (locale !== null) localStorage.setItem(LOCALE_KEY, locale);
  } catch {
    // Storage unavailable (private mode, blocked): then nothing was kept there either.
  }
  try {
    sessionStorage.clear();
  } catch {
    // As above.
  }
}

async function clearCaches(): Promise<void> {
  if (typeof caches === 'undefined') return;
  const keep = precacheName();
  const names = await caches.keys();
  await Promise.all(names.filter((name) => name !== keep).map((name) => caches.delete(name).catch(() => false)));
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = request.onerror = () => resolve();
    // Another connection is still open (this page's own, or another tab's): the browser deletes the
    // database once that closes, which needs no waiting here.
    request.onblocked = () => resolve();
  });
}

async function clearDatabases(): Promise<void> {
  // Older browsers (Firefox before 126) can't list databases; there the apps' own rule, keying stored
  // data by person id, is what protects.
  if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') return;
  const databases = await indexedDB.databases();
  await Promise.all(databases.flatMap((db) => (db.name && db.name !== WORKER_DATABASE ? [deleteDatabase(db.name)] : [])));
}

/** The origin private file system, where SQLite in WebAssembly and similar stores keep their files. */
async function clearFiles(): Promise<void> {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') return;
  const root = (await navigator.storage.getDirectory()) as FileSystemDirectoryHandle & { keys(): AsyncIterable<string> };
  const names: string[] = [];
  for await (const name of root.keys()) names.push(name);
  await Promise.all(names.map((name) => root.removeEntry(name, { recursive: true }).catch(() => undefined)));
}

type StorageBuckets = { keys(): Promise<string[]>; delete(name: string): Promise<void> };

/** Storage buckets (Chrome): each has its own IndexedDB, caches and files, which the steps above don't reach. */
async function clearBuckets(): Promise<void> {
  const buckets = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { storageBuckets?: StorageBuckets }).storageBuckets;
  if (!buckets) return;
  const names = await buckets.keys();
  await Promise.all(names.map((name) => buckets.delete(name).catch(() => undefined)));
}

/** Notifications still in the tray: their text was written for the person who was signed in. */
async function closeNotifications(): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration('/');
  for (const notification of (await registration?.getNotifications()) ?? []) notification.close();
}

/**
 * Removes what apps kept on this device for the person who was signed in: every Cache Storage cache
 * except the service worker's precache, `localStorage` (except the instance language),
 * `sessionStorage`, the IndexedDB databases (except the service worker's own), the origin private
 * file system and storage buckets, and closes the notifications shown. Never rejects, and resolves
 * after at most `waitMs`. The service worker stays registered: it is framework code, and the caches
 * it filled are gone.
 */
export async function clearDeviceData(waitMs = CLEAR_WAIT_MS): Promise<void> {
  clearWebStorage();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, waitMs);
  });
  const steps = [clearCaches, clearDatabases, clearFiles, clearBuckets, closeNotifications];
  const work = Promise.allSettled(steps.map((step) => step())).then(() => undefined);
  await Promise.race([work, timeout]);
  clearTimeout(timer);
}
