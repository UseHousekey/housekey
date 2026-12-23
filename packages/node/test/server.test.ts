import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { sql } from 'drizzle-orm';
import { defaultRandom, hkSetup, invites, ModuleError, people, remoteModule, roles, SESSION_COOKIE, type HousekeyModule, type RemoteModuleOptions } from '@housekey/core/internal';
import { createNodeServer, type NodeServer } from '../src/server';
import { ConfigError } from '../src/config';
import { openDatabase, sqliteDb } from '../src/db';
import { probe, unconfigured } from '../../../test/probe-modules';
import { helloHandler } from '../../../examples/services/hello/src/app';
import { jwksKeys } from '../../../examples/services/hello/src/verify';
import { apps } from '../../../test/generated/registry';

const ORIGIN = 'https://home.example.com';

let dir: string;
let assetsDir: string;
let servers: NodeServer[];
let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hk-node-server-'));
  assetsDir = join(dir, 'assets');
  mkdirSync(join(assetsDir, '_hk'), { recursive: true });
  writeFileSync(join(assetsDir, '_headers'), '/*\n  X-Content-Type-Options: nosniff\n  X-Frame-Options: DENY\n');
  writeFileSync(join(assetsDir, '_hk/hk.css'), 'body{}');
  writeFileSync(join(dir, 'secret.txt'), 'SECRET');
  servers = [];
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  for (const server of servers) await server.close({ drainMs: 100 });
  warn.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

function server(env: Record<string, string> = {}, modules: HousekeyModule[] = []): NodeServer {
  const s = createNodeServer({ modules, env: { PUBLIC_ORIGIN: ORIGIN, DATABASE_PATH: join(dir, 'data/housekey.db'), ASSETS_DIR: assetsDir, PORT: '0', ...env } });
  servers.push(s);
  return s;
}

function checkSetupCode(s: NodeServer, peer: string, headers: Record<string, string> = {}): Promise<Response> {
  return s.handle(
    new Request('http://housekey:8787/api/setup/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...headers },
      body: JSON.stringify({ code: 'WRONGWRONGWRONG' }),
    }),
    peer,
  );
}

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: string }).error;
}

/** Runs the core's migrations through a first request, then marks setup complete in the server's database file. */
async function completeSetup(s: NodeServer): Promise<void> {
  await s.handle(new Request('http://housekey:8787/api/me'), '203.0.113.7');
  const database = openDatabase(s.config.databasePath);
  await sqliteDb(database).orm.update(hkSetup).set({ completedAt: Date.now(), generatedCode: null });
  database.close();
}

/** Returns a session cookie for a new person, who joins with an invite. */
async function signIn(s: NodeServer, base: string): Promise<string> {
  await completeSetup(s);
  const database = openDatabase(s.config.databasePath);
  const svc = { db: sqliteDb(database), clock: Date.now, random: defaultRandom };
  const person = await people.createPerson(svc, { name: 'Alice' });
  const invite = await invites.createInvite(svc, person.id);
  database.close();
  const joined = await fetch(`${base}/join/${invite.token}`, { method: 'POST', headers: { Origin: ORIGIN }, redirect: 'manual' });
  expect(joined.status).toBe(303);
  const cookie = joined.headers.get('Set-Cookie')!;
  expect(cookie).toMatch(new RegExp(`^${SESSION_COOKIE}=.*; Secure`));
  return cookie.split(';')[0]!;
}

describe('createNodeServer', () => {
  it('refuses to start without PUBLIC_ORIGIN', () => {
    expect(() => createNodeServer({ env: { DATABASE_PATH: join(dir, 'x.db'), ASSETS_DIR: assetsDir } })).toThrow(ConfigError);
  });

  it('refuses to start without the static files', () => {
    expect(() => server({ ASSETS_DIR: join(dir, 'missing') })).toThrow(/Run the build first/);
  });

  it('rebuilds the request URL from PUBLIC_ORIGIN, so the Origin check passes behind a TLS proxy', async () => {
    const s = server();
    expect(await errorCode(await checkSetupCode(s, '203.0.113.7'))).toBe('forbidden');
    const wrongOrigin = await checkSetupCode(s, '203.0.113.7', { Origin: 'http://housekey:8787' });
    expect(await errorCode(wrongOrigin)).toBe('bad_origin');
  });

  it('never takes the origin from X-Forwarded-Host or X-Forwarded-Proto', async () => {
    const s = server({ TRUSTED_PROXIES: '10.0.0.0/8' });
    const spoofed = await checkSetupCode(s, '10.0.0.2', { Origin: 'http://evil.example', 'X-Forwarded-Host': 'evil.example', 'X-Forwarded-Proto': 'http' });
    expect(await errorCode(spoofed)).toBe('bad_origin');
    const page = await s.handle(new Request('http://housekey:8787/', { headers: { 'X-Forwarded-Host': 'evil.example' }, redirect: 'manual' }), '10.0.0.2');
    expect(page.headers.get('Location')).toBe('/setup');
  });

  it('keeps the configured host for a path that looks like another host', async () => {
    const s = server();
    const res = await s.handle(new Request('http://housekey:8787//evil.example/api/setup/check', { method: 'POST', headers: { Origin: 'https://evil.example' } }), '203.0.113.7');
    expect(await errorCode(res)).toBe('bad_origin');
    const ok = await s.handle(new Request('http://housekey:8787//evil.example/api/setup/check', { method: 'POST', headers: { Origin: ORIGIN } }), '203.0.113.7');
    expect(await errorCode(ok)).not.toBe('bad_origin');
  });

  it('counts rate limits per socket address when the peer is not a trusted proxy, however X-Forwarded-For varies', async () => {
    const s = server();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await checkSetupCode(s, '203.0.113.7', { 'X-Forwarded-For': `198.51.100.${i}` })).status);
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(403));
    expect(statuses[10]).toBe(429);
  });

  it('counts rate limits per forwarded client behind a trusted proxy', async () => {
    const s = server({ TRUSTED_PROXIES: '172.16.0.0/12' });
    for (let i = 0; i < 12; i++) {
      expect((await checkSetupCode(s, '::ffff:172.18.0.2', { 'X-Forwarded-For': `198.51.100.${i}` })).status).toBe(403);
    }
    const sameClient: number[] = [];
    for (let i = 0; i < 11; i++) sameClient.push((await checkSetupCode(s, '172.18.0.2', { 'X-Forwarded-For': `1.2.3.${i}, 203.0.113.9` })).status);
    expect(sameClient[10]).toBe(429);
  });

  it('serves static files through the core and answers unknown files with 404', async () => {
    const s = server();
    await completeSetup(s);
    const css = await s.handle(new Request('http://housekey:8787/_hk/hk.css'), '203.0.113.7');
    expect(css.status).toBe(200);
    expect(css.headers.get('X-Frame-Options')).toBe('DENY');
    expect(await css.text()).toBe('body{}');
    for (const path of ['/_hk/missing.js', '/_headers', '/%2e%2e/secret.txt', '/..%2fsecret.txt']) {
      const res = await s.handle(new Request(`http://housekey:8787${path}`), '203.0.113.7');
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain('SECRET');
    }
  });

  it('puts an absolute PUBLIC_ORIGIN icon URL in the link preview of a join link, and serves it without a cookie', async () => {
    const hello = apps.find((a) => a.id === 'hello')!;
    mkdirSync(join(assetsDir, 'apps/hello'), { recursive: true });
    writeFileSync(join(assetsDir, 'apps/hello/icon-512.png'), 'PNG');
    const s = createNodeServer({ apps: [hello], env: { PUBLIC_ORIGIN: ORIGIN, DATABASE_PATH: join(dir, 'data/housekey.db'), ASSETS_DIR: assetsDir, PORT: '0' } });
    servers.push(s);
    await completeSetup(s);
    const database = openDatabase(s.config.databasePath);
    const svc = { db: sqliteDb(database), clock: Date.now, random: defaultRandom };
    const person = await people.createPerson(svc, { name: 'Alice' });
    const invite = await invites.createInvite(svc, person.id);
    database.close();
    const page = await (await s.handle(new Request(`http://housekey:8787/join/${invite.token}`, { headers: { 'User-Agent': 'WhatsApp/2.24.21.83 i' } }), '203.0.113.7')).text();
    const image = /<meta property="og:image" content="([^"]+)">/.exec(page)?.[1];
    expect(image).toBe(`${ORIGIN}/apps/hello/icon-512.png`);
    const icon = await s.handle(new Request(`http://housekey:8787${new URL(image!).pathname}`), '203.0.113.7');
    expect(icon.status).toBe(200);
    expect(icon.headers.get('Content-Type')).toBe('image/png');
    expect(icon.headers.get('Set-Cookie')).toBeNull();
  });

  it('leads a used invite link back into the app for its person, and tells a signed-out browser it was used', async () => {
    const s = server();
    await completeSetup(s);
    const database = openDatabase(s.config.databasePath);
    const svc = { db: sqliteDb(database), clock: Date.now, random: defaultRandom };
    const invite = await invites.createInvite(svc, (await people.createPerson(svc, { name: 'Alice' })).id);
    database.close();
    const link = `http://housekey:8787/join/${invite.token}`;
    const joined = await s.handle(new Request(link, { method: 'POST', headers: { Origin: ORIGIN }, redirect: 'manual' }), '203.0.113.7');
    const cookie = joined.headers.get('Set-Cookie')!.split(';')[0]!;
    const back = await s.handle(new Request(link, { headers: { Cookie: cookie }, redirect: 'manual' }), '203.0.113.7');
    expect(back.status).toBe(303);
    expect(back.headers.get('Location')).toBe('/');
    const used = await s.handle(new Request(link), '203.0.113.7');
    expect(used.status).toBe(410);
    expect(await used.text()).toContain('This link has already been used');
  });

  it('logs a generated setup code, never a configured one', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await server().handle(new Request('http://housekey:8787/setup'), '203.0.113.7');
      expect(log.mock.calls.flat().join('\n')).toMatch(/housekey: setup code [A-Z0-9-]+/);
      log.mockClear();
      const configured = 'correct-horse-battery-staple';
      const res = await server({ DATABASE_PATH: join(dir, 'other.db'), SETUP_CODE: configured }).handle(new Request('http://housekey:8787/setup'), '203.0.113.7');
      expect(res.status).toBe(200);
      expect(log.mock.calls.flat().join('\n')).not.toContain(configured);
      expect(log.mock.calls.flat().join('\n')).not.toMatch(/setup code/);
    } finally {
      log.mockRestore();
    }
  });
});

describe('warnings for a likely misconfiguration', () => {
  const warnings = () => warn.mock.calls.map((c) => String(c[0]));

  it('warns at startup when PUBLIC_ORIGIN is set without TRUSTED_PROXIES', () => {
    server();
    expect(warnings().filter((w) => w.includes('TRUSTED_PROXIES is not set'))).toHaveLength(1);
    warn.mockClear();
    server({ DATABASE_PATH: join(dir, 'other.db'), TRUSTED_PROXIES: '10.0.0.0/8' });
    expect(warnings()).toEqual([]);
  });

  it('warns about a catch-all TRUSTED_PROXIES entry', () => {
    server({ TRUSTED_PROXIES: '0.0.0.0/0' });
    expect(warnings().some((w) => w.includes('TRUSTED_PROXIES contains 0.0.0.0/0, which trusts every address') && w.includes('client IP'))).toBe(true);
  });

  it('warns once per peer that sends X-Forwarded-For without being trusted, for at most five peers', async () => {
    const s = server({ TRUSTED_PROXIES: '10.0.0.0/8' });
    const xff = (peer: string) => s.handle(new Request('http://housekey:8787/_hk/hk.css', { headers: { 'X-Forwarded-For': '198.51.100.1' } }), peer);
    await xff('203.0.113.1');
    await xff('203.0.113.1');
    await xff('10.0.0.2');
    expect(warnings().filter((w) => w.includes('ignored X-Forwarded-For'))).toEqual([
      'housekey: ignored X-Forwarded-For from 203.0.113.1; if that is your reverse proxy, add it to TRUSTED_PROXIES',
    ]);
    for (let i = 2; i <= 7; i++) await xff(`203.0.113.${i}`);
    expect(warnings().filter((w) => w.includes('ignored X-Forwarded-For'))).toHaveLength(5);
  });

  it('warns once when browsers send an Origin other than PUBLIC_ORIGIN, and still refuses them', async () => {
    const s = server({ TRUSTED_PROXIES: '10.0.0.0/8' });
    for (let i = 0; i < 2; i++) {
      const res = await checkSetupCode(s, '203.0.113.7', { Origin: 'https://other.example' });
      expect(res.status).toBe(403);
      expect(await errorCode(res)).toBe('bad_origin');
    }
    await checkSetupCode(s, '203.0.113.7');
    expect(warnings()).toEqual([
      'housekey: a browser sent Origin https://other.example but PUBLIC_ORIGIN is https://home.example.com; its requests are refused. If people open Housekey at https://other.example, set PUBLIC_ORIGIN to it',
    ]);
  });
});

describe('the setup page on Node', () => {
  it('points to the server output, not the Cloudflare dashboard', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const page = await (await server().handle(new Request('http://housekey:8787/setup'), '203.0.113.7')).text();
      expect(page).toContain('docker compose logs housekey');
      expect(page).not.toContain('Cloudflare');
    } finally {
      log.mockRestore();
    }
  });
});

describe('the listening server', () => {
  it('prints the setup code at startup while setup is not finished, the same code /setup accepts', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const first = server();
      await first.listen();
      const lines = log.mock.calls.map((c) => String(c[0]));
      expect(lines).toContain('housekey: setup is not finished: open https://home.example.com/setup');
      const code = lines.find((l) => l.startsWith('housekey: setup code '));
      expect(code).toBeDefined();
      log.mockClear();
      await first.handle(new Request('http://housekey:8787/setup'), '203.0.113.7');
      expect(log.mock.calls.map((c) => String(c[0]))).toContain(code);

      await completeSetup(first);
      await first.close({ drainMs: 0 });
      log.mockClear();
      await server().listen();
      expect(log.mock.calls.flat().join('\n')).not.toMatch(/setup code|\/setup/);
    } finally {
      log.mockRestore();
    }
  });

  it('never prints a configured setup code at startup', async () => {
    const configured = 'correct-horse-battery-staple';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await server({ SETUP_CODE: configured }).listen();
      const output = log.mock.calls.flat().join('\n');
      expect(output).toContain('/setup');
      expect(output).not.toContain(configured);
      expect(output).not.toMatch(/setup code/);
    } finally {
      log.mockRestore();
    }
  });

  it('can listen again after the port was taken', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const { port } = blocker.address() as AddressInfo;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const s = server({ PORT: String(port), HOST: '127.0.0.1' });
      await expect(s.listen()).rejects.toMatchObject({ code: 'EADDRINUSE' });
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
      expect((await s.listen()).port).toBe(port);
    } finally {
      log.mockRestore();
      blocker.close();
    }
  });

  it('abandons background work that never finishes shortly after the drain, then closes the database', async () => {
    const stuck: HousekeyModule = {
      id: 'stuck',
      name: 'Stuck',
      permissions: [],
      migrations: [],
      routes(r) {
        r.post('/', { permission: 'signed-in' }, (c) => {
          c.waitUntil(new Promise<void>(() => {}));
          return c.json({ ok: true });
        });
      },
    };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const s = server({}, [stuck]);
      const { port } = await s.listen();
      const base = `http://127.0.0.1:${port}`;
      const cookie = await signIn(s, base);
      const res = await fetch(`${base}/api/stuck`, { method: 'POST', headers: { Origin: ORIGIN, Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });
      expect(res.status).toBe(200);
      const started = Date.now();
      await s.close({ drainMs: 50 });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(warn.mock.calls.map((c) => String(c[0]))).toContain('housekey: 1 tasks still running at shutdown were abandoned');
      const after = await s.handle(new Request('http://housekey:8787/api/me', { headers: { Cookie: cookie } }), '203.0.113.7');
      expect(after.status).toBe(500);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('answers the health endpoint over the socket before setup, as a container health check does', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { port } = await server().listen();
      const res = await fetch(`http://127.0.0.1:${port}/api/hk/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'ok' });
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    } finally {
      log.mockRestore();
    }
  });

  it('keeps an idle keep-alive connection open longer than a reverse proxy does', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { port } = await server().listen();
      const statuses: string[] = [];
      const socket = connect(port, '127.0.0.1');
      let data = '';
      socket.on('data', (d) => {
        data += d.toString();
        statuses.push(...(data.match(/HTTP\/1\.1 \d+/g) ?? []).slice(statuses.length));
      });
      const request = 'GET /api/hk/health HTTP/1.1\r\nHost: housekey\r\n\r\n';
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      socket.write(request);
      await vi.waitFor(() => expect(statuses).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 6_000));
      expect(socket.destroyed).toBe(false);
      socket.write(request);
      await vi.waitFor(() => expect(statuses).toEqual(['HTTP/1.1 200', 'HTTP/1.1 200']));
      socket.destroy();
    } finally {
      log.mockRestore();
    }
  }, 15_000);

  it('refuses raw traversal request lines', async () => {
    const s = server();
    await completeSetup(s);
    const { port } = await s.listen();
    for (const target of ['/../secret.txt', '/..\\secret.txt', '/_hk/..%2f..%2fsecret.txt', '/%2e%2e/%2e%2e/secret.txt']) {
      const response = await new Promise<string>((resolve, reject) => {
        let data = '';
        const socket = connect(port, '127.0.0.1', () => socket.write(`GET ${target} HTTP/1.1\r\nHost: housekey\r\nConnection: close\r\n\r\n`));
        socket.on('data', (d) => (data += d.toString()));
        socket.on('end', () => resolve(data));
        socket.on('error', reject);
      });
      expect(response, target).toMatch(/^HTTP\/1\.1 (400|404)/);
      expect(response, target).not.toContain('SECRET');
    }
  });

  it('on SIGTERM stops accepting, finishes requests in flight, waits for background work, then closes the database', async () => {
    let finishWork!: () => void;
    let finishRequest!: () => void;
    let startRequest!: () => void;
    const requestStarted = new Promise<void>((resolve) => (startRequest = resolve));
    const slow: HousekeyModule = {
      id: 'slow',
      name: 'Slow',
      permissions: [],
      migrations: [{ id: '0001_init', sql: 'CREATE TABLE slow_done (at INTEGER NOT NULL)' }],
      routes(r) {
        r.post('/', { permission: 'signed-in' }, (c) => {
          c.waitUntil(
            new Promise<void>((resolve) => (finishWork = resolve)).then(async () => {
              await c.db.orm.run(sql`INSERT INTO slow_done (at) VALUES (1)`);
            }),
          );
          return c.json({ ok: true });
        });
        r.get('/wait', { permission: 'signed-in' }, async (c) => {
          startRequest();
          await new Promise<void>((resolve) => (finishRequest = resolve));
          return c.json({ waited: true });
        });
      },
    };
    const s = server({}, [slow]);
    const before = process.listeners('SIGTERM');
    const { port } = await s.listen();
    const added = process.listeners('SIGTERM').filter((l) => !before.includes(l));
    expect(added).toHaveLength(1);
    const base = `http://127.0.0.1:${port}`;
    expect((await fetch(`${base}/_hk/hk.css`)).status).toBe(200);
    const cookie = await signIn(s, base);
    const res = await fetch(`${base}/api/slow`, { method: 'POST', headers: { Origin: ORIGIN, Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(200);
    const inFlight = fetch(`${base}/api/slow/wait`, { headers: { Cookie: cookie } });
    await requestStarted;

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    added[0]!('SIGTERM');
    const closed = s.close();
    let done = false;
    void closed.then(() => (done = true));
    await new Promise((r) => setTimeout(r, 200));
    expect(done).toBe(false);
    await expect(fetch(`${base}/_hk/hk.css`)).rejects.toThrow();
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    added[0]!('SIGTERM');
    expect(exit).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledWith('housekey: SIGTERM received again, exiting now');
    exit.mockRestore();

    finishRequest();
    const waited = await inFlight;
    expect(waited.status).toBe(200);
    expect(await waited.json()).toEqual({ waited: true });
    await new Promise((r) => setTimeout(r, 100));
    expect(done).toBe(false);
    finishWork();
    await closed;
    expect(log).toHaveBeenCalledWith('housekey: SIGTERM received, shutting down');
    log.mockRestore();
    expect(process.listeners('SIGTERM')).toEqual(before);
    const check = openDatabase(s.config.databasePath);
    expect(check.prepare('SELECT count(*) AS n FROM slow_done').get()).toEqual({ n: 1 });
    check.close();
  });
});

describe('module jobs on Node', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ticks once a minute while listening only when a module has a job, and aborts a running job on shutdown', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const signals: AbortSignal[] = [];
    const waits: HousekeyModule = {
      id: 'waits',
      permissions: [],
      migrations: [],
      routes() {},
      jobs: [
        {
          id: 'hold',
          every: 1,
          run: (ctx) =>
            new Promise<void>((resolve) => {
              signals.push(ctx.signal);
              ctx.signal.addEventListener('abort', () => resolve());
            }),
        },
      ],
    };
    const plain = server({ DATABASE_PATH: join(dir, 'plain.db') });
    const before = vi.getTimerCount();
    await plain.listen();
    const withoutJobs = vi.getTimerCount() - before;
    await plain.close({ drainMs: 100 });

    const s = server({ TIMEZONE: 'Europe/Amsterdam' }, [waits]);
    const start = vi.getTimerCount();
    await s.listen();
    expect(vi.getTimerCount() - start).toBe(withoutJobs + 1);
    await completeSetup(s);
    await vi.advanceTimersByTimeAsync(61_000);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0]!.aborted).toBe(false);
    await s.close({ drainMs: 100 });
    expect(signals[0]!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(signals).toHaveLength(1);
  });

  it('refuses a TIMEZONE that is not a time zone at startup', () => {
    expect(() => server({ TIMEZONE: 'Mars/Base' })).toThrow(ConfigError);
  });
});

describe('module secrets and the client IP on Node', () => {
  const modules = [probe, unconfigured];

  /** Joins as a new person through `handle`, returning the session cookie. */
  async function handleSignIn(s: NodeServer): Promise<string> {
    await completeSetup(s);
    const database = openDatabase(s.config.databasePath);
    const svc = { db: sqliteDb(database), clock: Date.now, random: defaultRandom };
    const person = await people.createPerson(svc, { name: 'Bob' });
    const invite = await invites.createInvite(svc, person.id);
    database.close();
    const joined = await s.handle(new Request(`http://housekey:8787/join/${invite.token}`, { method: 'POST', headers: { Origin: ORIGIN }, redirect: 'manual' }), '203.0.113.7');
    expect(joined.status).toBe(303);
    return joined.headers.get('Set-Cookie')!.split(';')[0]!;
  }

  async function probeIp(s: NodeServer, cookie: string, peer: string, headers: Record<string, string> = {}): Promise<unknown> {
    const res = await s.handle(new Request('http://housekey:8787/api/probe', { headers: { Cookie: cookie, ...headers } }), peer);
    expect(res.status).toBe(200);
    return ((await res.json()) as { clientIp: unknown }).clientIp;
  }

  it('gives modules the socket peer, or the forwarded address only from a trusted proxy', async () => {
    const direct = server({ PROBE_TOKEN: 'node-probe-token' }, modules);
    const cookie = await handleSignIn(direct);
    expect(await probeIp(direct, cookie, '::ffff:198.51.100.23')).toBe('198.51.100.23');
    expect(await probeIp(direct, cookie, '198.51.100.23', { 'X-Forwarded-For': '192.0.2.99' })).toBe('198.51.100.23');

    const proxied = server({ PROBE_TOKEN: 'node-probe-token', TRUSTED_PROXIES: '10.83.47.2', DATABASE_PATH: join(dir, 'data/proxied.db') }, modules);
    const proxiedCookie = await handleSignIn(proxied);
    expect(await probeIp(proxied, proxiedCookie, '10.83.47.2', { 'X-Forwarded-For': '2001:db8:7::1' })).toBe('2001:db8:7::1');
    expect(await probeIp(proxied, proxiedCookie, '10.83.47.9', { 'X-Forwarded-For': '2001:db8:7::1' })).toBe('10.83.47.9');
  });

  it('reads module secrets from its own env properties once: missing, empty or inherited answers 503 for that module only', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = server({ PROBE_TOKEN: 'node-probe-token', UNCONFIGURED_TOKEN: '' }, modules);
    const inherited = createNodeServer({ modules, env: Object.assign(Object.create({ UNCONFIGURED_TOKEN: 'inherited' }) as Record<string, string>, { PUBLIC_ORIGIN: ORIGIN, DATABASE_PATH: join(dir, 'data/inherited.db'), ASSETS_DIR: assetsDir, PORT: '0', PROBE_TOKEN: 'x' }) });
    servers.push(inherited);
    expect(errors.mock.calls.map((args) => args.join(' '))).toEqual([
      'housekey: module "unconfigured" is not configured: secret UNCONFIGURED_TOKEN is not set (or empty), so its routes answer 503 module_unconfigured; set it as a Worker secret or environment variable and restart or redeploy (the admin section lists them under House settings)',
      'housekey: module "unconfigured" is not configured: secret UNCONFIGURED_TOKEN is not set (or empty), so its routes answer 503 module_unconfigured; set it as a Worker secret or environment variable and restart or redeploy (the admin section lists them under House settings)',
    ]);
    errors.mockRestore();
    const cookie = await handleSignIn(s);
    const probed = await s.handle(new Request('http://housekey:8787/api/probe', { headers: { Cookie: cookie } }), '203.0.113.7');
    expect(await probed.json()).toEqual({ clientIp: '203.0.113.7', secrets: ['PROBE_TOKEN'] });
    const missing = await s.handle(new Request('http://housekey:8787/api/unconfigured', { headers: { Cookie: cookie } }), '203.0.113.7');
    expect(missing.status).toBe(503);
    expect(await missing.json()).toEqual({ error: 'module_unconfigured' });
  });
});

describe('remote modules on Node', () => {
  let services: HttpServer[] = [];
  afterEach(async () => {
    for (const s of services) {
      s.closeAllConnections();
      await new Promise((resolve) => s.close(resolve));
    }
    services = [];
  });

  /** Listens on a free loopback port with a fetch-style handler; returns the base URL. */
  async function listen(handler: (request: Request) => Promise<Response>): Promise<string> {
    const s = createHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value);
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const response = await handler(new Request(`http://localhost${req.url}`, { method: req.method, headers, ...(body ? { body } : {}) }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    services.push(s);
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }

  function hello(options: Partial<RemoteModuleOptions> = {}): HousekeyModule {
    return remoteModule({ id: 'hello', permissions: [{ id: 'hello.greet', description: 'Be greeted' }], target: { secret: 'HELLO_URL' }, ...options });
  }

  /** A Node server with the hello module, the example service behind it, and Alice with hello.greet. */
  async function setUp(options: Partial<RemoteModuleOptions> = {}, service?: (request: Request) => Promise<Response>, database = 'hello.db') {
    let housekey: NodeServer | null = null;
    const keys = jwksKeys(`${ORIGIN}/api/hk/jwks`, { fetch: ((url: string) => housekey!.handle(new Request(url), '127.0.0.1')) as typeof fetch });
    const url = await listen(service ?? helloHandler({ issuer: ORIGIN, audience: 'hello', keys }));
    housekey = server({ HELLO_URL: url, DATABASE_PATH: join(dir, 'data', database) }, [hello(options)]);
    await completeSetup(housekey);
    const db = openDatabase(housekey.config.databasePath);
    const svc = { db: sqliteDb(db), clock: Date.now, random: defaultRandom };
    const alice = await people.createPerson(svc, { name: 'Alice' });
    const role = await roles.createRole(svc, { name: 'greeters', permissions: ['hello.greet'] });
    await roles.assignRole(svc, alice.id, role.id);
    const invite = await invites.createInvite(svc, alice.id);
    db.close();
    const joined = await housekey.handle(new Request(`http://housekey:8787/join/${invite.token}`, { method: 'POST', headers: { Origin: ORIGIN }, redirect: 'manual' }), '203.0.113.7');
    const cookie = joined.headers.get('Set-Cookie')!.split(';')[0]!;
    const call = (path: string, init: RequestInit = {}) =>
      housekey!.handle(new Request(`http://housekey:8787${path}`, { ...init, headers: { Cookie: cookie, Origin: ORIGIN, ...(init.headers as Record<string, string>) } }), '203.0.113.7');
    return { housekey, call, url };
  }

  it('forwards over the network to the example service, which verifies the token against /api/hk/jwks', async () => {
    const { call } = await setUp();
    const res = await call('/api/hello');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ message: 'Hello Alice, you may: hello.greet', viewAs: false });
    const echo = await call('/api/hello/echo?x=1', { method: 'PUT', body: 'hello there', headers: { 'Content-Type': 'text/plain', 'Set-Me': 'no' } });
    expect(await echo.json()).toEqual({ method: 'PUT', path: '/echo', query: '?x=1', body: 'hello there', contentType: 'text/plain' });
    const headers = (await (await call('/api/hello/headers', { headers: { 'X-Forwarded-For': '192.0.2.1', 'X-User': 'admin' } })).json()) as { headers: string[] };
    expect(headers.headers).not.toContain('cookie');
    expect(headers.headers).not.toContain('x-forwarded-for');
    expect(headers.headers).not.toContain('x-user');
    expect(headers.headers).toContain('authorization');
  });

  it('answers 504 when the service is too slow and 502 when nothing listens', async () => {
    const slow = await setUp({ timeoutMs: 200 }, () => new Promise<Response>(() => {}));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await slow.call('/api/hello');
      expect(res.status).toBe(504);
      expect(await res.text()).not.toContain('127.0.0.1');
      const closed = await setUp({}, undefined, 'closed.db');
      const port = new URL(closed.url).port;
      await new Promise((resolve) => services.pop()!.close(resolve));
      const down = await closed.call('/api/hello');
      expect(down.status).toBe(502);
      const text = await down.text();
      expect(text).toBe('{"error":"upstream_unavailable"}');
      expect(errors.mock.calls.flat().join('\n')).not.toContain(port);
    } finally {
      errors.mockRestore();
    }
  }, 20_000);

  it('refuses a service binding target at startup and says to use a URL, before opening the database', () => {
    expect(() => server({}, [hello({ target: { binding: 'HELLO' } })])).toThrow(ModuleError);
    expect(() => server({}, [hello({ target: { binding: 'HELLO' } })])).toThrow(/only works on Cloudflare; on Node give the service's URL instead/);
    expect(existsSync(join(dir, 'data', 'housekey.db'))).toBe(false);
  });

  it('keeps its signing key across a restart', async () => {
    const kid = async (s: NodeServer) => {
      const res = await s.handle(new Request('http://housekey:8787/api/hk/jwks'), '127.0.0.1');
      return ((await res.json()) as { keys: { kid: string }[] }).keys[0]!.kid;
    };
    const first = server({ HELLO_URL: 'https://hello.example.net' }, [hello()]);
    await completeSetup(first);
    const before = await kid(first);
    await first.close({ drainMs: 0 });
    const second = server({ HELLO_URL: 'https://hello.example.net' }, [hello()]);
    expect(await kid(second)).toBe(before);
  });
});
