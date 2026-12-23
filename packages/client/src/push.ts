import { errorOfResponse, HousekeyError } from './error.js';

/**
 * Whether this device gets notifications from the instance:
 * - `unsupported`: the browser has no Web Push;
 * - `install-first`: iPhone or iPad Safari outside the home-screen app, where Web Push only works
 *   once the app is added to the home screen;
 * - `off`: possible, not turned on;
 * - `on`: this device receives them;
 * - `blocked`: the person refused the permission; only the browser's site settings can undo that.
 */
export type PushState = 'unsupported' | 'install-first' | 'off' | 'on' | 'blocked';

/**
 * Set when the person turns notifications off here, so the start-up repair doesn't turn them back on.
 * Signing out clears it with the rest of the site's storage.
 */
const OFF_KEY = 'hk.push';
const KEY_URL = '/api/hk/push-key';
const SUBSCRIPTION_URL = '/api/me/push';
/** How long to wait for the service worker before giving up (it may have failed to install). */
const WORKER_TIMEOUT_MS = 10_000;

function iosOutsideHomeScreen(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  if (!ios) return false;
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true || (typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches === true);
  return !standalone;
}

function viewingAs(): boolean {
  return typeof document !== 'undefined' && document.querySelector('meta[name="hk-runtime"]')?.getAttribute('data-view-as') === '1';
}

function supported(): boolean {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof PushManager !== 'undefined' && typeof Notification !== 'undefined';
}

function turnedOff(): boolean {
  try {
    return localStorage.getItem(OFF_KEY) === 'off';
  } catch {
    return false;
  }
}

function setTurnedOff(off: boolean): void {
  try {
    if (off) localStorage.setItem(OFF_KEY, 'off');
    else localStorage.removeItem(OFF_KEY);
  } catch {
    // Storage unavailable: the repair at start-up may turn notifications on again.
  }
}

async function call(method: string, url: string, body?: unknown): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (err) {
    throw new HousekeyError(0, 'network', err instanceof Error ? err.message : undefined);
  }
  if (!res.ok) throw (await errorOfResponse(res)).error;
  return res;
}

function decodeKey(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function sameBytes(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) return false;
  const view = new Uint8Array(a);
  return view.every((byte, i) => byte === b[i]);
}

function unavailable(err: unknown): HousekeyError {
  return err instanceof HousekeyError ? err : new HousekeyError(0, 'push_unavailable', err instanceof Error ? err.message : String(err));
}

async function registration(): Promise<ServiceWorkerRegistration> {
  try {
    const existing = await navigator.serviceWorker.getRegistration('/');
    if (!existing) await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the service worker did not start')), WORKER_TIMEOUT_MS);
    });
    try {
      return await Promise.race([navigator.serviceWorker.ready, timeout]);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    throw unavailable(err);
  }
}

async function publicKey(): Promise<Uint8Array<ArrayBuffer>> {
  const { publicKey } = (await (await call('GET', KEY_URL)).json()) as { publicKey: string };
  return decodeKey(publicKey);
}

async function subscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration('/');
  return (await reg?.pushManager.getSubscription()) ?? null;
}

/**
 * Subscribes with the instance's key (subscribing again when the key changed) and tells the server.
 * Needs the permission already granted. A subscription made here is removed again when the server
 * doesn't take it, so `state()` never says `on` for a device the server doesn't know.
 */
async function register(ready: Promise<[ServiceWorkerRegistration, Uint8Array<ArrayBuffer>]> = Promise.all([registration(), publicKey()])): Promise<void> {
  const [reg, key] = await ready;
  let current: PushSubscription | null;
  let created = false;
  try {
    current = await reg.pushManager.getSubscription();
    if (current && !sameBytes(current.options.applicationServerKey, key)) {
      await current.unsubscribe();
      current = null;
    }
    if (!current) {
      current = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      created = true;
    }
  } catch (err) {
    throw unavailable(err);
  }
  const json = current.toJSON();
  try {
    await call('PUT', SUBSCRIPTION_URL, { endpoint: json.endpoint, keys: json.keys });
  } catch (err) {
    if (created) await current.unsubscribe().catch(() => false);
    throw err;
  }
}

function refuseViewAs(): void {
  if (viewingAs()) throw new HousekeyError(403, 'view_as_read_only', 'notifications belong to the device, not to the person viewed');
}

export const push = {
  /** Whether this device gets notifications; see `PushState`. */
  async state(): Promise<PushState> {
    if (iosOutsideHomeScreen()) return 'install-first';
    if (!supported()) return 'unsupported';
    if (Notification.permission === 'denied') return 'blocked';
    if (Notification.permission !== 'granted') return 'off';
    return (await subscription()) ? 'on' : 'off';
  },

  /**
   * Turns notifications on for this device: asks the permission, subscribes and registers with the
   * server. Call it from a tap (a click handler), before any other `await`: iPhone refuses otherwise.
   * Resolves with the new state (`blocked` when the person said no). Rejects with a `HousekeyError`:
   * `network` when the server can't be reached, the server's code when it refuses
   * (`view_as_read_only` while an admin views as someone), and `push_unavailable` (status 0) when
   * the browser can't subscribe, for example with its push service turned off.
   */
  async enable(): Promise<PushState> {
    if (iosOutsideHomeScreen()) return 'install-first';
    if (!supported()) return 'unsupported';
    refuseViewAs();
    if (Notification.permission === 'denied') return 'blocked';
    // Started before the permission question, so subscribing follows the answer without waiting on
    // the network: browsers may tie subscribe() to the tap that started it.
    const ready = Promise.all([registration(), publicKey()]);
    ready.catch(() => {});
    const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    if (permission === 'denied') return 'blocked';
    if (permission !== 'granted') return 'off';
    setTurnedOff(false);
    await register(ready);
    return 'on';
  },

  /**
   * Turns notifications off for this device, here and on the server, and resolves with the new
   * state. It lasts until the device signs out: after signing in again, the app turns them back on
   * while the browser's permission is granted. Blocking them in the browser's settings is for good.
   */
  async disable(): Promise<PushState> {
    if (!supported() || iosOutsideHomeScreen()) return push.state();
    refuseViewAs();
    setTurnedOff(true);
    await (await subscription())?.unsubscribe();
    try {
      await call('DELETE', SUBSCRIPTION_URL);
    } catch (err) {
      // Signed out already: there is nothing left to remove on the server.
      if (!(err instanceof HousekeyError && err.status === 401)) throw err;
    }
    return push.state();
  },
};

/**
 * Runs on every app start (boot.js, not during view-as): while the permission is granted and the
 * person didn't turn notifications off since this device signed in, registers the subscription again. That repairs a new sign-in on the
 * device (signing out or a revoke removes the device's subscription on the server) and a changed key.
 */
export async function repairPush(): Promise<void> {
  if (!supported() || iosOutsideHomeScreen() || Notification.permission !== 'granted' || turnedOff()) return;
  try {
    await register();
  } catch (err) {
    console.warn('housekey: could not renew this device\'s notifications', err);
  }
}
