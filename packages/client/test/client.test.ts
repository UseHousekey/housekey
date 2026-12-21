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

  it('on 401 revoked clears the app caches and shows the no-access screen', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(401, { error: 'revoked' }));
    await expect(client.api('notes')).rejects.toMatchObject({ status: 401, code: 'revoked' });
    expect(deletedCaches.sort()).toEqual(['hk-apps', 'hk-pages']);
    expect(doc.appended).toHaveLength(1);
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('on 401 unauthenticated goes to /', async () => {
    doc.scriptData = { app: 'hello', version: 'v1' };
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(401, { error: 'unauthenticated' }));
    await expect(client.api('notes')).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(location.assign).toHaveBeenCalledWith('/');
  });

  it('on 401 unauthenticated only throws on a page not served by Housekey (a dev server)', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(401, { error: 'unauthenticated' }));
    await expect(client.api('notes')).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('handleStatus() runs the same handling for responses fetched elsewhere', async () => {
    const client = await loadClient();
    await client.handleStatus(403, { error: 'forbidden' });
    expect(doc.appended).toHaveLength(0);
    await client.handleStatus(401, { error: 'revoked' });
    expect(deletedCaches.sort()).toEqual(['hk-apps', 'hk-pages']);
    expect(doc.appended).toHaveLength(1);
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

  it('rejects without changing anything when offline or refused', async () => {
    const client = await loadClient();
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    await expect(client.signOut()).rejects.toMatchObject({ status: 0, code: 'network' });
    fetchMock.mockResolvedValueOnce(json(500, { error: 'internal' }));
    await expect(client.signOut()).rejects.toMatchObject({ status: 500, code: 'internal' });
    expect(deletedCaches).toEqual([]);
    expect(location.assign).not.toHaveBeenCalled();
  });

  it('treats 401 (already signed out) as done', async () => {
    const client = await loadClient();
    fetchMock.mockResolvedValueOnce(json(401, { error: 'revoked' }));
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
  serverClose(code: number) {
    this.emit('close', { code });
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
