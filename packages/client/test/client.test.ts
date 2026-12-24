import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Client = typeof import('../src/index');

interface FakeDocument {
  visibilityState: 'visible' | 'hidden';
  scriptData: Record<string, string> | null;
  listeners: Map<string, () => void>;
  appended: unknown[];
  viewAs?: boolean;
  locale?: string;
  /** The app declared `"install": "own"`, so the boot script tag carries `data-install="own"`. */
  ownInstall?: boolean;
}

let doc: FakeDocument;
let location: { origin: string; assign: ReturnType<typeof vi.fn>; reload: ReturnType<typeof vi.fn>; replace: ReturnType<typeof vi.fn> };
let deletedCaches: string[];
let fetchMock: ReturnType<typeof vi.fn>;
/** What an app left on the device: caches, web storage and IndexedDB databases. */
let device: {
  caches: string[];
  local: Map<string, string>;
  session: Map<string, string>;
  databases: string[] | null;
  deletedDatabases: string[];
  /** A database delete that never finishes, as when another tab keeps it open and the browser never reports it. */
  hangDelete: boolean;
};

function fakeStorage(map: () => Map<string, string>): Storage {
  return {
    getItem: (k: string) => map().get(k) ?? null,
    setItem: (k: string, v: string) => void map().set(k, v),
    removeItem: (k: string) => void map().delete(k),
    clear: () => map().clear(),
  } as unknown as Storage;
}

function leaveAppData(): void {
  device.caches = ['hk-pages', 'hk-apps', 'workbox-precache-v2-https://hk.test/', 'notes-images'];
  device.local = new Map([['notes.draft.p1', 'Buy milk'], ['hk.locale', 'nl']]);
  device.session = new Map([['notes.scroll', '120']]);
  device.databases = ['notes', 'workbox-expiration'];
}

function expectAppDataGone(): void {
  expect(deletedCaches.sort()).toEqual(['hk-apps', 'hk-pages', 'notes-images']);
  expect([...device.local]).toEqual([['hk.locale', 'nl']]);
  expect(device.session.size).toBe(0);
  expect(device.deletedDatabases).toEqual(['notes']);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const ME = {
  person: { id: 'p1', name: 'Alice' },
  permissions: ['notes.read'],
  settings: {},
  app: { id: 'hello', version: 'v1' },
  locale: 'en',
  viewAs: null,
};

interface FakeElement extends Record<string, unknown> {
  children: FakeElement[];
  listeners: Map<string, () => void>;
}

function fakeElement(tag = ''): FakeElement {
  const el: FakeElement = {
    tag,
    children: [],
    listeners: new Map(),
    setAttribute: () => {},
    append: (...children: FakeElement[]) => void el.children.push(...children),
    addEventListener: (type: string, fn: () => void) => el.listeners.set(type, fn),
    attachShadow: () => (el.shadow = fakeElement()),
    remove: () => {},
    focus: () => {},
    textContent: '',
    className: '',
  };
  return el;
}

async function loadClient(): Promise<Client> {
  vi.resetModules();
  return import('../src/index');
}

beforeEach(() => {
  doc = { visibilityState: 'visible', scriptData: null, listeners: new Map(), appended: [] };
  location = { origin: 'https://hk.test', assign: vi.fn(), reload: vi.fn(), replace: vi.fn() };
  deletedCaches = [];
  device = { caches: ['hk-pages', 'hk-apps'], local: new Map(), session: new Map(), databases: [], deletedDatabases: [], hangDelete: false };
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('location', location);
  vi.stubGlobal('caches', {
    keys: async () => [...device.caches],
    delete: async (name: string) => {
      deletedCaches.push(name);
      device.caches = device.caches.filter((c) => c !== name);
      return true;
    },
  });
  vi.stubGlobal('localStorage', fakeStorage(() => device.local));
  vi.stubGlobal('sessionStorage', fakeStorage(() => device.session));
  vi.stubGlobal('indexedDB', {
    get databases() {
      return device.databases === null ? undefined : async () => device.databases!.map((name) => ({ name, version: 1 }));
    },
    deleteDatabase: (name: string) => {
      const request: { onsuccess?: () => void; onerror?: () => void; onblocked?: () => void } = {};
      if (!device.hangDelete) {
        setTimeout(() => {
          device.deletedDatabases.push(name);
          request.onsuccess?.();
        }, 0);
      }
      return request;
    },
  });
  vi.stubGlobal('document', {
    get visibilityState() {
      return doc.visibilityState;
    },
    querySelector: (selector: string) => {
      if (selector === 'script[data-app]') return doc.scriptData ? { dataset: doc.scriptData } : null;
      if (selector === 'script[data-install="own"]') return doc.ownInstall ? {} : null;
      if (selector === 'meta[name="hk-runtime"]')
        return { getAttribute: (name: string) => (name === 'data-view-as' && doc.viewAs ? '1' : name === 'data-locale' ? (doc.locale ?? null) : null) };
      return null;
    },
    addEventListener: (type: string, fn: () => void) => doc.listeners.set(type, fn),
    createElement: (tag: string) => fakeElement(tag),
    body: { append: (el: unknown) => doc.appended.push(el) },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('api()', () => {
  it('calls /api/<module><path> with JSON in and out', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(200, { ok: 1 }));
    expect(await client.api('notes', '/items', { method: 'POST', json: { body: 'Milk' } })).toEqual({ ok: 1 });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/notes/items');
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{"body":"Milk"}');
    expect(init.credentials).toBe('same-origin');
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
  });

  it('returns undefined for 204', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await client.api('notes', '/1', { method: 'DELETE' })).toBeUndefined();
  });

  it('sends json with POST unless a method is given', async () => {
    const client = await loadClient();
    fetchMock.mockImplementation(async () => json(201, { ok: 1 }));
    await client.api('notes', '', { json: { body: 'Milk' } });
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[1].method).toBe('POST');
    await client.api('notes', '/1', { method: 'PUT', json: { body: 'Eggs' } });
    expect((fetchMock.mock.calls[1] as [string, RequestInit])[1].method).toBe('PUT');
    await client.api('notes');
    expect((fetchMock.mock.calls[2] as [string, RequestInit])[1].method).toBeUndefined();
  });

  it('maps error bodies to HousekeyError, with the code in the message', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(403, { error: 'forbidden', message: 'nope' }));
    await expect(client.api('notes')).rejects.toMatchObject({ name: 'HousekeyError', status: 403, code: 'forbidden', message: 'forbidden: nope', detail: 'nope' });
    fetchMock.mockResolvedValueOnce(json(400, { error: 'invalid_body', reason: 'name_required' }));
    await expect(client.api('notes')).rejects.toMatchObject({ code: 'invalid_body', reason: 'name_required', message: 'invalid_body' });
    fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 502 }));
    await expect(client.api('notes')).rejects.toMatchObject({ status: 502, code: 'http_error' });
    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }));
    await expect(client.api('notes')).rejects.toMatchObject({ status: 200, code: 'invalid_response' });
  });

  it('exposes Retry-After as retryAfter', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: { 'Retry-After': '120' } }));
    await expect(client.pairing.createCode()).rejects.toMatchObject({ status: 429, code: 'rate_limited', retryAfter: 120 });
    fetchMock.mockResolvedValueOnce(json(429, { error: 'rate_limited' }));
    const err = await client.pairing.createCode().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(client.HousekeyError);
    expect((err as InstanceType<Client['HousekeyError']>).retryAfter).toBeUndefined();
  });

  it('maps a network failure to status 0, code network', async () => {
    const client = await loadClient();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(client.api('notes')).rejects.toMatchObject({ status: 0, code: 'network' });
  });

  it("on 401 revoked shows the no-access screen and clears what apps stored, but not the worker's own data or the instance language", async () => {
    leaveAppData();
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(401, { error: 'revoked' }));
    await expect(client.api('notes')).rejects.toMatchObject({ status: 401, code: 'revoked' });
    expectAppDataGone();
    expect(doc.appended).toHaveLength(1);
    expect(location.replace).not.toHaveBeenCalled();
  });

  it('on 401 unauthenticated clears what apps stored, then goes to /', async () => {
    leaveAppData();
    doc.scriptData = { app: 'hello', version: 'v1' };
    const client = await loadClient();
    location.replace.mockImplementation(() => expectAppDataGone());
    fetchMock.mockResolvedValueOnce(json(401, { error: 'unauthenticated' }));
    await expect(client.api('notes')).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(location.replace).toHaveBeenCalledWith('/');
  });

  it('on 401 unauthenticated only throws on a page not served by Housekey (a dev server)', async () => {
    leaveAppData();
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(401, { error: 'unauthenticated' }));
    await expect(client.api('notes')).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(location.replace).not.toHaveBeenCalled();
    expect(deletedCaches).toEqual([]);
    expect(device.local.size).toBe(2);
  });

  it('handleStatus() runs the same handling for responses fetched elsewhere', async () => {
    const client = await loadClient();
    await client.handleStatus(403, { error: 'forbidden' });
    expect(doc.appended).toHaveLength(0);
    leaveAppData();
    await client.handleStatus(401, { error: 'revoked' });
    expectAppDataGone();
    expect(doc.appended).toHaveLength(1);
  });

  it('clears web storage and caches where the browser cannot list its databases', async () => {
    leaveAppData();
    device.databases = null;
    const client = await loadClient();
    await client.handleStatus(401, { error: 'revoked' });
    expect(deletedCaches.sort()).toEqual(['hk-apps', 'hk-pages', 'notes-images']);
    expect([...device.local.keys()]).toEqual(['hk.locale']);
    expect(device.deletedDatabases).toEqual([]);
  });

  it('rejects paths that leave the module, and json with GET or HEAD, before fetching', async () => {
    const client = await loadClient();
    for (const path of ['/../me/pair-code', '/%2e%2e/me', '/x/../../me', '/%2E%2E/admin/state']) {
      await expect(client.api('notes', path), path).rejects.toThrow(TypeError);
    }
    await expect(client.api('notes', '', { method: 'GET', json: {} })).rejects.toThrow(/GET/);
    await expect(client.api('notes', '', { method: 'head', json: {} })).rejects.toThrow(/HEAD/);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockImplementation(async () => json(200, { ok: 1 }));
    await client.api('notes', '/?q=1');
    await client.api('notes', '/a/../b');
    expect(fetchMock.mock.calls.map((c) => (c as [string])[0])).toEqual(['/api/notes/?q=1', '/api/notes/a/../b']);
  });

  it('rejects (never throws synchronously) on a bad module id or path', async () => {
    const client = await loadClient();
    const bad = client.api('../admin');
    expect(bad).toBeInstanceOf(Promise);
    await expect(bad).rejects.toThrow(TypeError);
    await expect(client.api('notes', 'items')).rejects.toThrow(/path/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('me() on a device that held another person', () => {
  it('remembers the first person without clearing anything', async () => {
    leaveAppData();
    device.local.delete('hk.person');
    doc.scriptData = { app: 'hello', version: 'v1' };
    const client = await loadClient();
    fetchMock.mockResolvedValue(json(200, ME));
    await client.me();
    expect(device.local.get('hk.person')).toBe('p1');
    expect(deletedCaches).toEqual([]);
    expect(location.reload).not.toHaveBeenCalled();
  });

  it('clears the earlier person\'s data and reloads before the app goes on', async () => {
    leaveAppData();
    device.local.set('hk.person', 'p0');
    doc.scriptData = { app: 'hello', version: 'v1' };
    const client = await loadClient();
    fetchMock.mockResolvedValue(json(200, ME));
    let resolved = false;
    void client.me().then(() => (resolved = true));
    await vi.waitFor(() => expect(location.reload).toHaveBeenCalledTimes(1));
    expect(deletedCaches.sort()).toEqual(['hk-apps', 'hk-pages', 'notes-images']);
    expect(device.deletedDatabases).toEqual(['notes']);
    expect([...device.local].sort()).toEqual([['hk.locale', 'nl'], ['hk.person', 'p1']]);
    await new Promise((r) => setTimeout(r, 0));
    expect(resolved).toBe(false);
  });

  it('keeps everything while the admin views the app as someone', async () => {
    leaveAppData();
    device.local.set('hk.person', 'admin');
    doc.scriptData = { app: 'hello', version: 'v1' };
    const client = await loadClient();
    fetchMock.mockResolvedValue(json(200, { ...ME, viewAs: { adminName: 'Grandma' } }));
    await client.me();
    expect(device.local.get('hk.person')).toBe('admin');
    expect(deletedCaches).toEqual([]);
  });

  it('clears without reloading on a page not served by Housekey (a dev server)', async () => {
    leaveAppData();
    device.local.set('hk.person', 'p0');
    const client = await loadClient();
    fetchMock.mockResolvedValue(json(200, ME));
    expect((await client.me()).person.id).toBe('p1');
    expect(device.local.has('notes.draft.p1')).toBe(false);
    expect(location.reload).not.toHaveBeenCalled();
  });
});

describe('what clearing reaches besides storage and caches', () => {
  it('removes the private file system and storage buckets, and closes shown notifications', async () => {
    const removed: string[] = [];
    const bucketsDeleted: string[] = [];
    const close = vi.fn();
    vi.stubGlobal('navigator', {
      storage: {
        getDirectory: async () => ({
          async *keys() {
            yield* ['app.sqlite3', 'photos'];
          },
          removeEntry: async (name: string, options: unknown) => {
            expect(options).toEqual({ recursive: true });
            removed.push(name);
          },
        }),
      },
      storageBuckets: { keys: async () => ['drafts'], delete: async (name: string) => void bucketsDeleted.push(name) },
      serviceWorker: { getRegistration: async () => ({ getNotifications: async () => [{ close }, { close }] }) },
    });
    const { clearDeviceData } = await import('../src/clear');
    await clearDeviceData();
    expect(removed.sort()).toEqual(['app.sqlite3', 'photos']);
    expect(bucketsDeleted).toEqual(['drafts']);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('keeps only the precache of this origin, not every cache named like one', async () => {
    device.caches = ['workbox-precache-v2-https://hk.test/', 'workbox-precache-mine', 'hk-apps'];
    const { clearDeviceData } = await import('../src/clear');
    await clearDeviceData();
    expect(device.caches).toEqual(['workbox-precache-v2-https://hk.test/']);
  });
});

describe('me() and can()', () => {
  it('can() throws not_ready before me() resolved, then checks permissions', async () => {
    const client = await loadClient();
    expect(() => client.can('notes.read')).toThrow(expect.objectContaining({ code: 'not_ready' }));
    fetchMock.mockResolvedValueOnce(json(200, ME));
    await client.me();
    expect(client.can('notes.read')).toBe(true);
    expect(client.can('notes.write')).toBe(false);
  });

  it('caches me() per page unless refreshed, and retries after a failure', async () => {
    const client = await loadClient();
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    await expect(client.me()).rejects.toMatchObject({ code: 'network' });
    fetchMock.mockResolvedValue(json(200, ME));
    await client.me();
    await client.me();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockResolvedValue(json(200, ME));
    await client.me({ refresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('signOut()', () => {
  it('posts to /api/me/signout, clears what apps stored and then goes to /', async () => {
    leaveAppData();
    const client = await loadClient();
    location.replace.mockImplementation(() => expectAppDataGone());
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await client.signOut();
    expect(fetchMock).toHaveBeenCalledWith('/api/me/signout', { method: 'POST', credentials: 'same-origin' });
    expect(location.replace).toHaveBeenCalledWith('/');
  });

  it('goes to / after a few seconds when clearing hangs', async () => {
    vi.useFakeTimers();
    leaveAppData();
    device.hangDelete = true;
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const done = client.signOut();
    await vi.advanceTimersByTimeAsync(2999);
    expect(location.replace).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(location.replace).toHaveBeenCalledWith('/');
    expect(device.local.has('notes.draft.p1')).toBe(false);
    expect(deletedCaches).toContain('notes-images');
  });

  it('throws view_as_read_only and keeps local state while the admin views as someone', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(403, { error: 'view_as_read_only', message: 'Read-only' }));
    leaveAppData();
    await expect(client.signOut()).rejects.toMatchObject({ status: 403, code: 'view_as_read_only' });
    expect(deletedCaches).toEqual([]);
    expect(device.local.size).toBe(2);
    expect(location.replace).not.toHaveBeenCalled();
  });

  it('rejects without changing anything when offline or refused', async () => {
    const client = await loadClient();
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    await expect(client.signOut()).rejects.toMatchObject({ status: 0, code: 'network' });
    fetchMock.mockResolvedValueOnce(json(500, { error: 'internal' }));
    await expect(client.signOut()).rejects.toMatchObject({ status: 500, code: 'internal' });
    expect(deletedCaches).toEqual([]);
    expect(location.replace).not.toHaveBeenCalled();
  });

  it('treats 401 (already signed out) as done', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(401, { error: 'revoked' }));
    await client.signOut();
    expect(location.replace).toHaveBeenCalledWith('/');
  });
});

describe('pairing', () => {
  it('creates a code with POST /api/me/pair-code and formats it', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(200, { code: '12345678', expiresAt: 1 }));
    expect(await client.pairing.createCode()).toEqual({ code: '12345678', expiresAt: 1 });
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/me/pair-code');
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('POST');
    expect(client.pairing.format('12345678')).toBe('1234 5678');
  });

  it('show() creates a code and draws the dialog', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(200, { code: '12345678', expiresAt: Date.UTC(2026, 0, 1, 12, 0) }));
    expect(await client.pairing.show()).toMatchObject({ code: '12345678' });
    expect(doc.appended).toHaveLength(1);
  });
});

describe('onAppChange()', () => {
  it('is a no-op (logged once) without data-app', async () => {
    const client = await loadClient();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    client.onAppChange();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(doc.listeners.size).toBe(0);
    expect(info).toHaveBeenCalledTimes(1);
    info.mockRestore();
  });

  it('does nothing while the assignment matches', async () => {
    doc.scriptData = { app: 'hello', version: 'v1' };
    const client = await loadClient();
    fetchMock.mockResolvedValue(json(200, ME));
    client.onAppChange();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(location.reload).not.toHaveBeenCalled();
  });

  it('clears caches and reloads on load when the app or version changed', async () => {
    doc.scriptData = { app: 'hello', version: 'v1' };
    const client = await loadClient();
    fetchMock.mockResolvedValue(json(200, { ...ME, app: { id: 'hello', version: 'v2' } }));
    client.onAppChange();
    await vi.waitFor(() => expect(location.reload).toHaveBeenCalledTimes(1));
    expect(deletedCaches.sort()).toEqual(['hk-apps', 'hk-pages']);
  });

  it('checks again on visibilitychange to visible, at most once per 60 s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    doc.scriptData = { app: 'hello', version: 'v1' };
    const client = await loadClient();
    fetchMock.mockImplementation(async () => json(200, ME));
    client.onAppChange();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const onVisible = doc.listeners.get('visibilitychange')!;

    vi.advanceTimersByTime(30_000);
    onVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(30_000);
    doc.visibilityState = 'hidden';
    onVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    doc.visibilityState = 'visible';
    fetchMock.mockImplementation(async () => json(200, { ...ME, app: { id: 'second', version: 'v9' } }));
    onVisible();
    await vi.waitFor(() => expect(location.reload).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reloads when the page now answers for another person (view-as started or ended)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    doc.scriptData = { app: 'hello', version: 'v1' };
    const client = await loadClient();
    fetchMock.mockImplementation(async () => json(200, ME));
    client.onAppChange();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(location.reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(61_000);
    fetchMock.mockImplementation(async () => json(200, { ...ME, person: { id: 'p2', name: 'Bob' } }));
    doc.listeners.get('visibilitychange')!();
    await vi.waitFor(() => expect(location.reload).toHaveBeenCalledTimes(1));
  });

  it('reloads when the person no longer has an app', async () => {
    doc.scriptData = { app: 'hello', version: 'v1' };
    const client = await loadClient();
    fetchMock.mockResolvedValue(json(200, { ...ME, app: null }));
    client.onAppChange();
    await vi.waitFor(() => expect(location.reload).toHaveBeenCalledTimes(1));
  });
});

describe('install', () => {
  function withUserAgent(ua: string, standalone = false) {
    vi.stubGlobal('navigator', { userAgent: ua, maxTouchPoints: ua.includes('iPhone') ? 5 : 0, standalone });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: standalone }) });
  }

  it('detects the platform', async () => {
    const client = await loadClient();
    withUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1');
    expect(client.install.platform()).toBe('ios-safari');
    withUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148', true);
    expect(client.install.platform()).toBe('ios-standalone');
    expect(client.install.isStandalone()).toBe(true);
    withUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Instagram 300.0');
    expect(client.install.platform()).toBe('in-app-browser');
    withUserAgent('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36');
    expect(client.install.platform()).toBe('android');
    withUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36');
    expect(client.install.platform()).toBe('desktop');
  });
});

describe('install: adding to the home screen', () => {
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 Version/18.4 Mobile/15E148 Safari/604.1';
  const IPHONE_CHROME = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 CriOS/140.0 Mobile/15E148 Safari/604.1';
  const OLD_IPHONE_FIREFOX = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_3 like Mac OS X) AppleWebKit/605.1.15 FxiOS/120.0 Mobile/15E148 Safari/605.1.15';
  const IPAD = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.4 Safari/605.1.15';
  const INSTAGRAM = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Instagram 300.0';
  const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36';
  const ANDROID_FIREFOX = 'Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0';
  const WEBVIEW = 'Mozilla/5.0 (Linux; Android 15; Pixel 9; wv) AppleWebKit/537.36 Version/4.0 Chrome/140.0 Mobile Safari/537.36';
  const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.4 Safari/605.1.15';
  const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36';

  interface FakeWindow {
    listeners: Map<string, (event?: unknown) => void>;
    standalone: boolean;
    displayModeChange?: () => void;
  }
  let win: FakeWindow;

  function browser(ua: string, options: { standalone?: boolean; touch?: number } = {}): void {
    win.standalone = options.standalone ?? false;
    vi.stubGlobal('navigator', { userAgent: ua, maxTouchPoints: options.touch ?? (/iPhone/.test(ua) ? 5 : 0), standalone: false });
  }

  function offer(outcome: 'accepted' | 'dismissed' = 'dismissed') {
    return { preventDefault: vi.fn(), prompt: vi.fn(async () => {}), userChoice: Promise.resolve({ outcome, platform: 'web' }) };
  }

  function texts(node: FakeElement | undefined): string[] {
    if (!node) return [];
    const own = typeof node.textContent === 'string' && node.textContent && node.tag !== 'style' ? [node.textContent] : [];
    return [...own, ...texts(node.shadow as FakeElement | undefined), ...node.children.flatMap((child) => texts(child))];
  }

  beforeEach(() => {
    delete (globalThis as { __housekeyInstall?: unknown }).__housekeyInstall;
    win = { listeners: new Map(), standalone: false };
    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: (event?: unknown) => void) => win.listeners.set(type, fn),
      matchMedia: () => ({
        get matches() {
          return win.standalone;
        },
        addEventListener: (_type: string, fn: () => void) => (win.displayModeChange = fn),
      }),
    });
    browser(WINDOWS);
  });

  afterEach(() => {
    delete (globalThis as { __housekeyInstall?: unknown }).__housekeyInstall;
  });

  it('tells per platform how the app can be added', async () => {
    const client = await loadClient();
    const cases: [string, string, { standalone?: boolean; touch?: number }?][] = [
      [IPHONE, 'instructions'],
      [IPHONE_CHROME, 'instructions'],
      [OLD_IPHONE_FIREFOX, 'none'],
      [IPAD, 'instructions', { touch: 5 }],
      [IPHONE, 'installed', { standalone: true }],
      [ANDROID, 'installed', { standalone: true }],
      [INSTAGRAM, 'none'],
      [WEBVIEW, 'none'],
      [ANDROID, 'none'],
      [ANDROID_FIREFOX, 'instructions'],
      [MAC, 'none'],
      [WINDOWS, 'none'],
    ];
    for (const [ua, expected, options] of cases) {
      browser(ua, options);
      expect([ua, client.install.can()]).toEqual([ua, expected]);
    }
  });

  it('uses an offer the boot script kept before the toolkit loaded', async () => {
    const kept = offer();
    (globalThis as { __housekeyInstall?: unknown }).__housekeyInstall = { event: kept, installed: false };
    browser(ANDROID);
    const client = await loadClient();
    expect(client.install.can()).toBe('prompt');
    browser(INSTAGRAM);
    expect(client.install.can()).toBe('none');
  });

  it('keeps a later offer itself, holds back the browser banner only for an app with its own install, and tells onChange', async () => {
    browser(ANDROID);
    const client = await loadClient();
    const seen: string[] = [];
    const stop = client.install.onChange((state) => seen.push(state));
    const event = offer();
    win.listeners.get('beforeinstallprompt')!(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(client.install.can()).toBe('prompt');
    expect(seen).toEqual(['prompt']);
    doc.ownInstall = true;
    const second = offer();
    win.listeners.get('beforeinstallprompt')!(second);
    expect(second.preventDefault).toHaveBeenCalled();
    expect(seen).toEqual(['prompt']);
    stop();
    win.listeners.get('appinstalled')!();
    expect(seen).toEqual(['prompt']);
    expect(client.install.can()).toBe('installed');
  });

  it('prompt() uses the offer once and resolves with the answer', async () => {
    browser(WINDOWS);
    const client = await loadClient();
    const seen: string[] = [];
    client.install.onChange((state) => seen.push(state));
    const event = offer('dismissed');
    win.listeners.get('beforeinstallprompt')!(event);
    expect(await client.install.prompt()).toBe('dismissed');
    expect(event.prompt).toHaveBeenCalledTimes(1);
    expect(client.install.can()).toBe('none');
    expect(seen).toEqual(['prompt', 'none']);
    await expect(client.install.prompt()).rejects.toMatchObject({ name: 'HousekeyError', status: 0, code: 'install_unavailable' });
    expect(event.prompt).toHaveBeenCalledTimes(1);

    win.listeners.get('beforeinstallprompt')!(offer('accepted'));
    expect(await client.install.prompt()).toBe('accepted');
    expect(client.install.can()).toBe('installed');
    expect(seen).toEqual(['prompt', 'none', 'prompt', 'installed']);
  });

  it('tells onChange when the page starts running as the installed app', async () => {
    browser(IPHONE);
    const client = await loadClient();
    const seen: string[] = [];
    client.install.onChange((state) => seen.push(state));
    win.standalone = true;
    win.displayModeChange!();
    expect(seen).toEqual(['installed']);
  });

  it('showSteps() shows the iPhone steps in the instance language, without a pairing code: iOS copies the sign-in into the installed app', async () => {
    browser(IPHONE);
    const client = await loadClient();
    const done = client.install.showSteps();
    const english = texts(doc.appended[0] as FakeElement);
    expect(english).toEqual([
      'Add to your home screen',
      'Tap the Share button (a square with an arrow pointing up), at the bottom or top of the screen. Don’t see it? Tap ⋯ first.',
      'Scroll down and tap "Add to Home Screen".',
      'Keep "Open as Web App" on if you see it, and tap "Add".',
      'Done',
    ]);
    const card = ((doc.appended[0] as FakeElement).shadow as FakeElement).children[1]!.children[0]!;
    card.children.at(-1)!.listeners.get('click')!();
    await done;

    doc.locale = 'nl';
    void client.install.showSteps();
    expect(texts(doc.appended[1] as FakeElement)).toEqual([
      'Zet op je beginscherm',
      'Tik op de Deel-knop (een vierkantje met een pijl omhoog), onder- of bovenaan het scherm. Zie je hem niet? Tik dan eerst op ⋯.',
      'Scrol omlaag en tik op "Zet op beginscherm".',
      'Laat "Open als webapp" aan staan als je dat ziet, en tik op "Voeg toe".',
      'Klaar',
    ]);
  });

  it('showSteps() names where Share is in other iPhone browsers, and the menu in Firefox on Android', async () => {
    const client = await loadClient();
    browser(IPHONE_CHROME);
    void client.install.showSteps();
    expect(texts(doc.appended[0] as FakeElement)).toEqual([
      'Add to your home screen',
      'Tap the Share button: in Chrome at the right of the address bar, in Firefox and Edge in the menu (☰ or ⋯).',
      'Scroll down and tap "Add to Home Screen".',
      'Keep "Open as Web App" on if you see it, and tap "Add".',
      'Done',
    ]);
    browser(ANDROID_FIREFOX);
    void client.install.showSteps();
    const android = texts(doc.appended[1] as FakeElement);
    expect(android).toEqual(['Add to your home screen', 'Open the browser menu (⋮).', 'Tap "Install" or "Add to Home screen".', 'Done']);
  });

  it('a second showSteps() resolves the first, which it replaces', async () => {
    browser(IPHONE);
    const client = await loadClient();
    let first = false;
    void client.install.showSteps().then(() => (first = true));
    void client.install.showSteps();
    await Promise.resolve();
    expect(first).toBe(true);
  });

  it('prompt() keeps the offer when the browser refuses it outside a tap', async () => {
    browser(ANDROID);
    const client = await loadClient();
    const event = offer();
    event.prompt.mockRejectedValueOnce(Object.assign(new Error('needs a user gesture'), { name: 'NotAllowedError' }));
    win.listeners.get('beforeinstallprompt')!(event);
    await expect(client.install.prompt()).rejects.toMatchObject({ name: 'HousekeyError', status: 0, code: 'install_unavailable' });
    expect(client.install.can()).toBe('prompt');
    expect(await client.install.prompt()).toBe('dismissed');
    expect(event.prompt).toHaveBeenCalledTimes(2);
  });

  it('the boot script keeps the offer and the install for a toolkit that loads later', async () => {
    const boot = new Map<string, (event?: unknown) => void>();
    vi.stubGlobal('addEventListener', (type: string, fn: (event?: unknown) => void) => boot.set(type, fn));
    vi.stubGlobal('sessionStorage', { removeItem: () => {} });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    browser(ANDROID);
    vi.resetModules();
    await import('../src/boot');
    const event = offer();
    boot.get('beforeinstallprompt')!(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    const client = await loadClient();
    expect(client.install.can()).toBe('prompt');
    boot.get('appinstalled')!();
    expect(client.install.can()).toBe('installed');

    doc.ownInstall = true;
    const held = offer();
    boot.get('beforeinstallprompt')!(held);
    expect(held.preventDefault).toHaveBeenCalled();
  });
});

class FakeSocket {
  static all: FakeSocket[] = [];
  readonly sent: string[] = [];
  readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  closedWith: number | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  addEventListener(type: string, fn: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  emit(type: string, event: unknown = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  send(text: string) {
    this.sent.push(text);
  }
  close(code = 1005) {
    this.closedWith = code;
  }
  open() {
    this.emit('open');
  }
  receive(frame: unknown) {
    this.emit('message', { data: typeof frame === 'string' ? frame : JSON.stringify(frame) });
  }
  serverClose(code: number, reason = '') {
    this.emit('close', { code, reason });
  }
}

describe('live.subscribe()', () => {
  beforeEach(() => {
    FakeSocket.all = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('location', { ...location, protocol: 'https:', host: 'home.example' });
    vi.useFakeTimers();
  });

  function recorder() {
    const events: unknown[] = [];
    return {
      events,
      handlers: {
        reset: () => events.push('reset'),
        message: (data: unknown, key?: string) => events.push(key === undefined ? { data } : { data, key }),
        forget: (key: string) => events.push({ forget: key }),
        status: (status: string) => events.push(status),
      },
    };
  }

  it('shares one socket, sends the reset and kept values, and closes after the last stop()', async () => {
    const { live } = await loadClient();
    const a = recorder();
    const stopA = live.subscribe('home.lights', a.handlers);
    expect(FakeSocket.all).toHaveLength(1);
    const socket = FakeSocket.all[0]!;
    expect(socket.url).toBe('wss://home.example/api/hk/live');
    socket.open();
    expect(socket.sent).toEqual(['{"subscribe":["home.lights"]}']);
    socket.receive({ topic: 'home.lights', reset: true });
    socket.receive({ topic: 'home.lights', key: 'kitchen', data: { on: true } });
    socket.receive({ topic: 'home.lights', data: 'event' });
    socket.receive({ topic: 'home.lights', forget: 'hall' });
    expect(a.events).toEqual(['connecting', 'reset', 'live', { data: { on: true }, key: 'kitchen' }, { data: 'event' }, { forget: 'hall' }]);

    const b = recorder();
    const stopB = live.subscribe('home.lights', b.handlers);
    expect(b.events).toEqual(['reset', { data: { on: true }, key: 'kitchen' }, 'live']);
    const c = recorder();
    const stopC = live.subscribe('home.doors', c.handlers);
    expect(FakeSocket.all).toHaveLength(1);
    await Promise.resolve();
    expect(socket.sent.at(-1)).toBe('{"subscribe":["home.doors"]}');
    expect(c.events).toEqual(['connecting']);

    stopA();
    stopA();
    stopB();
    await Promise.resolve();
    expect(socket.sent.at(-1)).toBe('{"unsubscribe":["home.lights"]}');
    expect(socket.closedWith).toBeNull();
    stopC();
    expect(socket.closedWith).toBe(1000);
    socket.serverClose(1000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('reports forbidden for a topic the person may not see', async () => {
    const { live } = await loadClient();
    const a = recorder();
    live.subscribe('home.secure', a.handlers);
    FakeSocket.all[0]!.open();
    FakeSocket.all[0]!.receive({ topic: 'home.secure', error: 'forbidden' });
    expect(a.events).toEqual(['connecting', 'forbidden']);
  });

  it('reconnects at once after 4000, with backoff after other closes, and calls me() after 4401', async () => {
    fetchMock.mockImplementation(async () => json(200, ME));
    const { live } = await loadClient();
    const a = recorder();
    live.subscribe('home.lights', a.handlers);
    FakeSocket.all[0]!.open();
    await vi.advanceTimersByTimeAsync(5_000);
    FakeSocket.all[0]!.serverClose(4000);
    expect(FakeSocket.all).toHaveLength(2);
    expect(a.events).toEqual(['connecting', 'offline', 'connecting']);

    FakeSocket.all[1]!.open();
    FakeSocket.all[1]!.serverClose(1006);
    expect(FakeSocket.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeSocket.all).toHaveLength(3);
    expect(fetchMock).not.toHaveBeenCalled();

    // Never opened: maybe a refused upgrade, so me() checks the session.
    FakeSocket.all[2]!.serverClose(1006);
    expect(fetchMock).toHaveBeenCalledWith('/api/me', expect.anything());
    await vi.advanceTimersByTimeAsync(2000);
    expect(FakeSocket.all).toHaveLength(4);
    FakeSocket.all[3]!.open();
    FakeSocket.all[3]!.serverClose(4401);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reconnects right away when the page becomes visible again', async () => {
    const { live } = await loadClient();
    live.subscribe('home.lights');
    FakeSocket.all[0]!.open();
    FakeSocket.all[0]!.serverClose(1006);
    doc.listeners.get('visibilitychange')!();
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('sends ping every 30 seconds and drops a socket that stays silent', async () => {
    const { live } = await loadClient();
    live.subscribe('home.lights');
    const socket = FakeSocket.all[0]!;
    socket.open();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(socket.sent.at(-1)).toBe('ping');
    socket.receive('pong');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(socket.closedWith).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.closedWith).toBe(1005);
    // The browser may take a minute to report the close of a dead connection; the page doesn't wait for it.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.all).toHaveLength(2);
    socket.serverClose(1006);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('checks the socket with a quick ping when the page becomes visible, and replaces it if silent', async () => {
    const { live } = await loadClient();
    const a = recorder();
    live.subscribe('home.lights', a.handlers);
    const socket = FakeSocket.all[0]!;
    socket.open();
    doc.listeners.get('visibilitychange')!();
    expect(socket.sent.at(-1)).toBe('ping');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.closedWith).toBe(1005);
    expect(a.events.at(-1)).toBe('offline');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.all).toHaveLength(2);

    FakeSocket.all[1]!.open();
    doc.listeners.get('visibilitychange')!();
    FakeSocket.all[1]!.receive('pong');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeSocket.all[1]!.closedWith).toBeNull();
  });

  it('after a reset of a socket it was let in on, reconnects at once with the reset token, however soon', async () => {
    const { live } = await loadClient();
    live.subscribe('home.lights');
    const token = 'a'.repeat(32);
    FakeSocket.all[0]!.open();
    FakeSocket.all[0]!.receive({ topic: 'home.lights', reset: true });
    await vi.advanceTimersByTimeAsync(1_000);
    FakeSocket.all[0]!.serverClose(4000, `reconnect ${token}`);
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[1]!.url).toBe(`wss://home.example/api/hk/live?reset=${token}`);

    // Once let in, the token is spent: a later connect goes without it.
    FakeSocket.all[1]!.open();
    FakeSocket.all[1]!.receive({ topic: 'home.lights', reset: true });
    FakeSocket.all[1]!.serverClose(1006);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeSocket.all).toHaveLength(3);
    expect(FakeSocket.all[2]!.url).toBe('wss://home.example/api/hk/live');
  });

  it('waits after a socket refused with a reset token, then brings the token', async () => {
    const { live } = await loadClient();
    live.subscribe('home.lights');
    const token = 'b'.repeat(32);
    FakeSocket.all[0]!.open();
    FakeSocket.all[0]!.serverClose(4000, `reconnect ${token}`);
    expect(FakeSocket.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[1]!.url).toBe(`wss://home.example/api/hk/live?reset=${token}`);
  });

  it('backs off when the server closes every fresh socket with 4000', async () => {
    const { live } = await loadClient();
    live.subscribe('home.lights');
    let handled = 0;
    const answer = () => {
      while (handled < FakeSocket.all.length) {
        const socket = FakeSocket.all[handled++]!;
        socket.open();
        socket.serverClose(4000);
      }
    };
    answer();
    for (let s = 0; s < 60; s++) {
      await vi.advanceTimersByTimeAsync(1_000);
      answer();
    }
    expect(FakeSocket.all.length).toBeLessThanOrEqual(8);
    const before = FakeSocket.all.length;
    for (let s = 0; s < 60; s++) {
      await vi.advanceTimersByTimeAsync(1_000);
      answer();
    }
    expect(FakeSocket.all.length - before).toBeLessThanOrEqual(4);
  });

  it('sends the subscription changes of one task as one frame', async () => {
    const { live } = await loadClient();
    const stopA = live.subscribe('home.a');
    const socket = FakeSocket.all[0]!;
    socket.open();
    expect(socket.sent).toEqual(['{"subscribe":["home.a"]}']);
    live.subscribe('home.b');
    live.subscribe('home.c');
    const stopD = live.subscribe('home.d');
    stopD();
    stopA();
    await Promise.resolve();
    expect(socket.sent.slice(1)).toEqual(['{"unsubscribe":["home.a"]}', '{"subscribe":["home.b","home.c"]}']);
    for (let i = 0; i < 25; i++) live.subscribe(`home.t${i}`)();
    await Promise.resolve();
    expect(socket.sent).toHaveLength(3);
  });

  it('warns once and waits for the page to be shown after five refused upgrades, and warns once on 4429', async () => {
    fetchMock.mockImplementation(async () => json(200, ME));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { live } = await loadClient();
    live.subscribe('home.lights');
    for (let i = 0; i < 5; i++) {
      FakeSocket.all.at(-1)!.serverClose(1006);
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(FakeSocket.all).toHaveLength(5);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('refused the connection 5 times');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(FakeSocket.all).toHaveLength(5);
    doc.listeners.get('visibilitychange')!();
    expect(FakeSocket.all).toHaveLength(6);

    for (let i = 0; i < 2; i++) {
      FakeSocket.all.at(-1)!.open();
      FakeSocket.all.at(-1)!.serverClose(4429);
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(FakeSocket.all).toHaveLength(8);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[1]![0])).toContain('too many open tabs');
    warn.mockRestore();
  });
});

describe('onMeChange()', () => {
  beforeEach(() => {
    FakeSocket.all = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('location', { ...location, protocol: 'https:', host: 'home.example' });
    vi.useFakeTimers();
  });

  const NO_ROLE = { ...ME, permissions: [] };

  it('keeps a live connection for a page without topics, so a role given meanwhile reaches it without a reload', async () => {
    const client = await loadClient();
    fetchMock.mockImplementation(async () => json(200, NO_ROLE));
    await client.me();
    const seen: string[][] = [];
    client.onMeChange((who) => seen.push(who.permissions));
    expect(FakeSocket.all).toHaveLength(1);
    const socket = FakeSocket.all[0]!;
    socket.open();
    expect(socket.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    // The first open checks again too: a change made between me() and this socket had no reset.
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockImplementation(async () => json(200, ME));
    socket.serverClose(4000, `reconnect ${'c'.repeat(32)}`);
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[1]!.url).toBe(`wss://home.example/api/hk/live?reset=${'c'.repeat(32)}`);
    FakeSocket.all[1]!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([['notes.read']]);
    expect(client.can('notes.read')).toBe(true);
    expect(location.reload).not.toHaveBeenCalled();
  });

  it('stays on the no-access screen after a revoke: no more live retries, and a later unauthenticated leaves the page alone', async () => {
    const client = await loadClient();
    fetchMock.mockImplementation(async () => json(200, ME));
    await client.me();
    client.onMeChange(() => {});
    FakeSocket.all[0]!.open();
    await vi.advanceTimersByTimeAsync(0);
    fetchMock.mockImplementation(async () => json(401, { error: 'revoked' }));
    FakeSocket.all[0]!.serverClose(4000, `reconnect ${'d'.repeat(32)}`);
    expect(FakeSocket.all).toHaveLength(2);
    // The upgrade is refused: the browser reports only a close, and me() finds out why.
    FakeSocket.all[1]!.serverClose(1006);
    await vi.advanceTimersByTimeAsync(0);
    expect(doc.appended).toHaveLength(1);

    // The revoked answer removed the cookie, so anything asked from now on would say unauthenticated.
    fetchMock.mockImplementation(async () => json(401, { error: 'unauthenticated' }));
    await vi.advanceTimersByTimeAsync(60_000);
    client.live.subscribe('home.lights');
    client.onMeChange(() => {});
    expect(FakeSocket.all).toHaveLength(2);
    await expect(client.me({ refresh: true })).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(location.replace).not.toHaveBeenCalled();
    expect(doc.appended).toHaveLength(1);
  });

  it('shows the no-access screen, not /, when a page opened signed in finds its session gone', async () => {
    const client = await loadClient();
    fetchMock.mockImplementation(async () => json(200, ME));
    await client.me();
    client.onMeChange(() => {});
    FakeSocket.all[0]!.open();
    await vi.advanceTimersByTimeAsync(0);
    // Another tab got the dead session's cookie removed first, so this page only ever hears unauthenticated.
    fetchMock.mockImplementation(async () => json(401, { error: 'unauthenticated' }));
    FakeSocket.all[0]!.serverClose(4000, `reconnect ${'e'.repeat(32)}`);
    FakeSocket.all[1]!.serverClose(1006);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(doc.appended).toHaveLength(1);
    expect(location.replace).not.toHaveBeenCalled();
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('tells nothing when me() answers the same, and stops with the last listener', async () => {
    const client = await loadClient();
    fetchMock.mockImplementation(async () => json(200, ME));
    await client.me();
    const fn = vi.fn();
    const stop = client.onMeChange(fn);
    await client.me({ refresh: true });
    expect(fn).not.toHaveBeenCalled();

    const stopTopic = client.live.subscribe('home.lights');
    stopTopic();
    expect(FakeSocket.all[0]!.closedWith).toBeNull();
    stop();
    stop();
    expect(FakeSocket.all[0]!.closedWith).toBe(1000);
    fetchMock.mockImplementation(async () => json(200, NO_ROLE));
    await client.me({ refresh: true });
    expect(fn).not.toHaveBeenCalled();
  });

  it('reports a role given before the first socket opened, and each of several quick changes at once', async () => {
    const client = await loadClient();
    fetchMock.mockImplementation(async () => json(200, NO_ROLE));
    await client.me();
    const seen: string[][] = [];
    client.onMeChange((who) => seen.push(who.permissions));
    fetchMock.mockImplementation(async () => json(200, ME));
    FakeSocket.all[0]!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([['notes.read']]);

    // Three admin writes within a second: every reconnect is immediate, not after a growing delay.
    const answers = [NO_ROLE, ME, NO_ROLE];
    for (const [i, answer] of answers.entries()) {
      fetchMock.mockImplementation(async () => json(200, answer));
      FakeSocket.all.at(-1)!.serverClose(4000, `reconnect ${String(i).repeat(32)}`);
      expect(FakeSocket.all).toHaveLength(i + 2);
      FakeSocket.all.at(-1)!.open();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(seen).toEqual([['notes.read'], [], ['notes.read'], []]);
  });

  it('reloads instead of reporting a change when me() answers for another person, such as view-as started in another tab', async () => {
    doc.scriptData = { app: 'hello', version: 'v1' };
    device.local.set('hk.person', ME.person.id);
    const client = await loadClient();
    fetchMock.mockImplementation(async () => json(200, ME));
    await client.me();
    const fn = vi.fn();
    client.onMeChange(fn);
    fetchMock.mockImplementation(async () => json(200, { ...ME, person: { id: 'p2', name: 'Bob' }, viewAs: { adminName: 'Alice' } }));
    void client.me({ refresh: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(location.reload).toHaveBeenCalledTimes(1);
    expect(deletedCaches).toEqual(['hk-pages', 'hk-apps']);
    expect(fn).not.toHaveBeenCalled();
    expect(client.can('notes.read')).toBe(true);
  });

  it('keeps the newest answer when two refreshes come back out of order', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(200, NO_ROLE));
    await client.me();
    const seen: string[][] = [];
    client.onMeChange((who) => seen.push(who.permissions));
    let answerFirst!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (answerFirst = r)));
    const first = client.me({ refresh: true });
    fetchMock.mockResolvedValueOnce(json(200, ME));
    await client.me({ refresh: true });
    answerFirst(json(200, NO_ROLE));
    await first;
    expect(seen).toEqual([['notes.read']]);
    expect(client.can('notes.read')).toBe(true);
  });
});

describe('push', () => {
  const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36';
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 Version/18.4 Mobile/15E148 Safari/604.1';
  const KEY = `B${'A'.repeat(86)}`;

  interface FakePush {
    permission: NotificationPermission;
    askAnswer: NotificationPermission;
    subscription: { endpoint: string; key: Uint8Array; unsubscribe: ReturnType<typeof vi.fn> } | null;
    subscribed: number;
    storage: Map<string, string>;
  }

  function fakePush(ua = ANDROID, options: { standalone?: boolean; supported?: boolean } = {}): FakePush {
    const state: FakePush = { permission: 'default', askAnswer: 'granted', subscription: null, subscribed: 0, storage: new Map() };
    const pushManager = {
      getSubscription: async () =>
        state.subscription && {
          options: { applicationServerKey: state.subscription.key.buffer },
          unsubscribe: state.subscription.unsubscribe,
          toJSON: () => ({ endpoint: state.subscription!.endpoint, keys: { p256dh: 'p', auth: 'a' } }),
        },
      subscribe: async ({ applicationServerKey }: { applicationServerKey: Uint8Array }) => {
        state.subscribed++;
        const unsubscribe = vi.fn(async () => {
          state.subscription = null;
          return true;
        });
        state.subscription = { endpoint: `https://fcm.googleapis.com/fcm/send/${state.subscribed}`, key: applicationServerKey, unsubscribe };
        return pushManager.getSubscription();
      },
    };
    const registration = { pushManager };
    const navigatorValue: Record<string, unknown> = { userAgent: ua, maxTouchPoints: ua.includes('iPhone') ? 5 : 0, standalone: options.standalone ?? false };
    if (options.supported !== false) {
      navigatorValue.serviceWorker = { getRegistration: async () => registration, register: async () => registration, ready: Promise.resolve(registration) };
      vi.stubGlobal('PushManager', function PushManager() {});
      vi.stubGlobal('Notification', {
        get permission() {
          return state.permission;
        },
        requestPermission: async () => (state.permission = state.askAnswer),
      });
    } else {
      vi.stubGlobal('PushManager', undefined);
      vi.stubGlobal('Notification', undefined);
    }
    vi.stubGlobal('navigator', navigatorValue);
    vi.stubGlobal('window', { matchMedia: () => ({ matches: options.standalone ?? false }) });
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => state.storage.get(k) ?? null,
      setItem: (k: string, v: string) => state.storage.set(k, v),
      removeItem: (k: string) => state.storage.delete(k),
    });
    return state;
  }

  function serverAnswers() {
    fetchMock.mockImplementation(async (url: string) => (url === '/api/hk/push-key' ? json(200, { publicKey: KEY }) : new Response(null, { status: 204 })));
  }

  it('says install-first on iPhone Safari outside the home-screen app, and unsupported without Web Push', async () => {
    const client = await loadClient();
    fakePush(IPHONE, { supported: false });
    expect(await client.push.state()).toBe('install-first');
    expect(await client.push.enable()).toBe('install-first');
    fakePush(IPHONE, { standalone: true });
    expect(await client.push.state()).toBe('off');
    fakePush(ANDROID, { supported: false });
    expect(await client.push.state()).toBe('unsupported');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('goes from off to on: asks permission, subscribes with the server key and registers', async () => {
    const client = await loadClient();
    const state = fakePush();
    serverAnswers();
    expect(await client.push.state()).toBe('off');
    expect(await client.push.enable()).toBe('on');
    expect(state.subscribed).toBe(1);
    const put = fetchMock.mock.calls.find(([, init]) => (init as RequestInit).method === 'PUT') as [string, RequestInit];
    expect(put[0]).toBe('/api/me/push');
    expect(JSON.parse(put[1].body as string)).toEqual({ endpoint: 'https://fcm.googleapis.com/fcm/send/1', keys: { p256dh: 'p', auth: 'a' } });
    expect(await client.push.state()).toBe('on');
  });

  it('says blocked when the permission is refused', async () => {
    const client = await loadClient();
    const state = fakePush();
    state.askAnswer = 'denied';
    expect(await client.push.enable()).toBe('blocked');
    expect(await client.push.state()).toBe('blocked');
    expect(state.subscribed).toBe(0);
    state.permission = 'default';
    state.askAnswer = 'default';
    expect(await client.push.enable()).toBe('off');
  });

  it('turns off here and on the server, and the start-up repair leaves it off', async () => {
    const client = await loadClient();
    const state = fakePush();
    serverAnswers();
    await client.push.enable();
    expect(await client.push.disable()).toBe('off');
    expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/me/push' && (init as RequestInit).method === 'DELETE')).toBe(true);
    const { repairPush } = await import('../src/push');
    fetchMock.mockClear();
    await repairPush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.subscription).toBeNull();
  });

  it('repairs itself at start-up while permission is granted: subscribes again after a sign-out and when the key changed', async () => {
    const state = fakePush();
    serverAnswers();
    state.permission = 'granted';
    const { repairPush } = await import('../src/push');
    await repairPush();
    expect(state.subscribed).toBe(1);
    const firstUnsubscribe = state.subscription!.unsubscribe;
    await repairPush();
    expect(state.subscribed).toBe(1);
    fetchMock.mockImplementation(async (url: string) => (url === '/api/hk/push-key' ? json(200, { publicKey: `B${'Q'.repeat(86)}` }) : new Response(null, { status: 204 })));
    await repairPush();
    expect(firstUnsubscribe).toHaveBeenCalled();
    expect(state.subscribed).toBe(2);
    expect(fetchMock.mock.calls.filter(([url, init]) => url === '/api/me/push' && (init as RequestInit).method === 'PUT')).toHaveLength(3);
  });

  it('stays off when the server refuses the subscription: the browser subscription made for it is removed', async () => {
    const client = await loadClient();
    const state = fakePush();
    fetchMock.mockImplementation(async (url: string) =>
      url === '/api/hk/push-key' ? json(200, { publicKey: KEY }) : json(400, { error: 'invalid_body', reason: 'invalid_subscription', message: 'endpoint is not a known push service' }),
    );
    await expect(client.push.enable()).rejects.toMatchObject({ name: 'HousekeyError', status: 400, code: 'invalid_body', reason: 'invalid_subscription' });
    expect(state.subscribed).toBe(1);
    expect(state.subscription).toBeNull();
    expect(await client.push.state()).toBe('off');
  });

  it('keeps a subscription it did not make when the server refuses at start-up', async () => {
    const state = fakePush();
    serverAnswers();
    state.permission = 'granted';
    const { repairPush } = await import('../src/push');
    await repairPush();
    fetchMock.mockImplementation(async (url: string) => (url === '/api/hk/push-key' ? json(200, { publicKey: KEY }) : json(503, { error: 'unavailable' })));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await repairPush();
    warn.mockRestore();
    expect(state.subscription).not.toBeNull();
  });

  it('refuses during view-as before asking or subscribing, so the admin device is never subscribed', async () => {
    const client = await loadClient();
    const state = fakePush();
    serverAnswers();
    doc.viewAs = true;
    await expect(client.push.enable()).rejects.toMatchObject({ name: 'HousekeyError', status: 403, code: 'view_as_read_only' });
    await expect(client.push.disable()).rejects.toMatchObject({ code: 'view_as_read_only' });
    expect(state.permission).toBe('default');
    expect(state.subscribed).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects with push_unavailable when the browser cannot subscribe', async () => {
    const client = await loadClient();
    const state = fakePush();
    serverAnswers();
    const registration = await (navigator as unknown as { serviceWorker: { ready: Promise<{ pushManager: { subscribe: unknown } }> } }).serviceWorker.ready;
    registration.pushManager.subscribe = async () => {
      throw new DOMException('Registration failed - push service not available', 'AbortError');
    };
    await expect(client.push.enable()).rejects.toMatchObject({ name: 'HousekeyError', status: 0, code: 'push_unavailable' });
    expect(state.subscription).toBeNull();
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')).toBe(false);
  });

  it('rejects with push_unavailable when the service worker never starts', async () => {
    vi.useFakeTimers();
    const client = await loadClient();
    fakePush();
    serverAnswers();
    (navigator as unknown as { serviceWorker: { ready: Promise<unknown> } }).serviceWorker.ready = new Promise(() => {});
    const enabling = client.push.enable();
    const checked = expect(enabling).rejects.toMatchObject({ code: 'push_unavailable' });
    await vi.advanceTimersByTimeAsync(10_000);
    await checked;
  });

  it('fetches the key while the permission question is open', async () => {
    const client = await loadClient();
    const state = fakePush();
    serverAnswers();
    let keyFetchedBeforeAnswer = false;
    const ask = state;
    (Notification as unknown as { requestPermission: () => Promise<NotificationPermission> }).requestPermission = async () => {
      await Promise.resolve();
      keyFetchedBeforeAnswer = fetchMock.mock.calls.some(([url]) => url === '/api/hk/push-key');
      return (ask.permission = 'granted');
    };
    expect(await client.push.enable()).toBe('on');
    expect(keyFetchedBeforeAnswer).toBe(true);
  });
});
