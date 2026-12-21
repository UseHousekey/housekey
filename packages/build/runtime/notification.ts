/** What the service worker shows for a push message. */
export interface ShownNotification {
  title: string;
  body: string;
  /** Where a tap goes: an absolute URL on the instance. */
  url: string;
  tag?: string;
  icon?: string;
}

/**
 * Where a tap on a notification may go: a path on the instance itself, as an absolute URL. Anything
 * else (another site, `//host`, a backslash trick, `javascript:`) becomes the instance's `/`. The
 * server checks this already; this repeats it on the device.
 */
export function notificationTarget(url: unknown, origin: string): string {
  const home = `${origin}/`;
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//') || /[\\\u0000-\u0020\u007f]/.test(url)) return home;
  try {
    const target = new URL(url, origin);
    return target.origin === origin ? target.href : home;
  } catch {
    return home;
  }
}

/**
 * Reads a push message's JSON. Returns null when it can't be read, so the caller shows a generic
 * notification: iPhone requires one for every push.
 */
export function readNotification(text: string | null, origin: string): ShownNotification | null {
  if (text === null) return null;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null) return null;
  const { title, body, url, tag, icon } = data as Record<string, unknown>;
  if (typeof title !== 'string' || title === '') return null;
  const shown: ShownNotification = { title, body: typeof body === 'string' ? body : '', url: notificationTarget(url, origin) };
  if (typeof tag === 'string' && tag !== '') shown.tag = tag;
  const iconUrl = typeof icon === 'string' ? notificationTarget(icon, origin) : null;
  if (iconUrl !== null && iconUrl !== `${origin}/`) shown.icon = iconUrl;
  return shown;
}

/**
 * Whether a tap may show its target in this open window: an app page (`/` or under `/apps/`) of the
 * instance, never the admin section or setup, where navigating away would lose what is being done.
 */
export function isAppWindow(url: string, origin: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin && (parsed.pathname === '/' || parsed.pathname.startsWith('/apps/'));
  } catch {
    return false;
  }
}

/** Where a tap goes, from the data a shown notification carries: the same check again, as the data could come from elsewhere. */
export function clickTarget(data: unknown, origin: string): string {
  const url = typeof data === 'object' && data !== null ? (data as { url?: unknown }).url : undefined;
  if (typeof url !== 'string') return `${origin}/`;
  try {
    const parsed = new URL(url);
    return parsed.origin === origin ? notificationTarget(parsed.pathname + parsed.search + parsed.hash, origin) : `${origin}/`;
  } catch {
    return `${origin}/`;
  }
}
