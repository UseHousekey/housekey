import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Client = typeof import('../src/index');

interface FakeDocument {
  visibilityState: 'visible' | 'hidden';
  scriptData: Record<string, string> | null;
  listeners: Map<string, () => void>;
  appended: unknown[];
}

let doc: FakeDocument;
let location: { assign: ReturnType<typeof vi.fn>; reload: ReturnType<typeof vi.fn> };
let deletedCaches: string[];
let fetchMock: ReturnType<typeof vi.fn>;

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

function fakeElement(): Record<string, unknown> {
  const el: Record<string, unknown> = {
    setAttribute: () => {},
    append: (...children: unknown[]) => void children,
    addEventListener: () => {},
    attachShadow: () => fakeElement(),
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
  location = { assign: vi.fn(), reload: vi.fn() };
  deletedCaches = [];
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('location', location);
  vi.stubGlobal('caches', {
    delete: async (name: string) => {
      deletedCaches.push(name);
      return true;
    },
  });
  vi.stubGlobal('document', {
    get visibilityState() {
      return doc.visibilityState;
    },
    querySelector: (selector: string) => {
      if (selector === 'script[data-app]') return doc.scriptData ? { dataset: doc.scriptData } : null;
      return null;
    },
    addEventListener: (type: string, fn: () => void) => doc.listeners.set(type, fn),
    createElement: () => fakeElement(),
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

  it('maps error bodies to HousekeyError', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(403, { error: 'forbidden', message: 'nope' }));
    await expect(client.api('notes')).rejects.toMatchObject({ name: 'HousekeyError', status: 403, code: 'forbidden', message: 'nope' });
    fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 502 }));
    await expect(client.api('notes')).rejects.toMatchObject({ status: 502, code: 'http_error' });
    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }));
    await expect(client.api('notes')).rejects.toMatchObject({ status: 200, code: 'invalid_response' });
  });

  it('maps a network failure to status 0, code network', async () => {
    const client = await loadClient();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(client.api('notes')).rejects.toMatchObject({ status: 0, code: 'network' });
  });

  it('on 401 revoked clears the app caches and shows the no-access screen', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(401, { error: 'revoked' }));
    await expect(client.api('notes')).rejects.toMatchObject({ status: 401, code: 'revoked' });
    expect(deletedCaches.sort()).toEqual(['hk-apps', 'hk-pages']);
    expect(doc.appended).toHaveLength(1);
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('on 401 unauthenticated goes to /', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(401, { error: 'unauthenticated' }));
    await expect(client.api('notes')).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(location.assign).toHaveBeenCalledWith('/');
  });

  it('validates the module id and path', async () => {
    const client = await loadClient();
    expect(() => client.api('../admin')).toThrow(TypeError);
    expect(() => client.api('notes', 'items')).toThrow(/path/);
    expect(fetchMock).not.toHaveBeenCalled();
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
  it('posts to /api/me/signout, clears caches and goes to /', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await client.signOut();
    expect(fetchMock).toHaveBeenCalledWith('/api/me/signout', { method: 'POST', credentials: 'same-origin' });
    expect(deletedCaches.sort()).toEqual(['hk-apps', 'hk-pages']);
    expect(location.assign).toHaveBeenCalledWith('/');
  });

  it('throws view_as_read_only and keeps local state while the admin views as someone', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(403, { error: 'view_as_read_only', message: 'Read-only' }));
    await expect(client.signOut()).rejects.toMatchObject({ status: 403, code: 'view_as_read_only' });
    expect(deletedCaches).toEqual([]);
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('still clears local state when offline', async () => {
    const client = await loadClient();
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    await client.signOut();
    expect(location.assign).toHaveBeenCalledWith('/');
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
