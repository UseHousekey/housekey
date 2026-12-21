import { DurableObject } from 'cloudflare:workers';
import { createHousekey, validateModules, type HkDb, type HousekeyApp, type HousekeyOptions, type ServiceFetcher } from '@housekey/core';
import { createLiveHub, PUSH_LIMITS, runScheduled, schema, testPushTransportOption, type LiveHub, type LiveIdentity, type LiveMessage, type LivePlatform, type LiveSocket } from '@housekey/core/internal';
import { d1Drizzle as drizzle } from '@housekey/core/drivers';

/** The bindings and variables the Worker reads (see `wrangler.jsonc`). */
export interface CloudflareEnv {
  DB: D1Database;
  ASSETS: Fetcher;
  LOCALE?: string;
  SETUP_CODE?: string;
  /** An IANA time zone such as `Europe/Amsterdam` for daily jobs, instead of the one stored at setup. */
  TIMEZONE?: string;
  /** The `HousekeyLive` Durable Object; without it live updates are off. */
  HK_LIVE?: DurableObjectNamespace<HousekeyLive>;
}

/** Core options other than the ones the adapter builds from the environment; passed through as is. */
export type CreateWorkerOptions = Omit<HousekeyOptions, 'db' | 'assets' | 'config'>;

interface PreparedBatchItem {
  getQuery(): { sql: string; params: unknown[] };
  mapResult(result: unknown, isFromBatch: boolean): unknown;
}

/** Wraps a D1 binding in the core's database port. */
export function d1Db(d1: D1Database): HkDb {
  const orm = drizzle(d1, { schema });
  return {
    orm,
    // drizzle-orm 0.45's D1 batch fails on raw `sql` queries with parameters (it reads a
    // prepared statement that raw queries don't have), so statements are prepared here.
    batch: async (queries) => {
      const prepared = queries.map((q) => (q as unknown as { _prepare(): PreparedBatchItem })._prepare());
      const statements = prepared.map((p) => {
        const query = p.getQuery();
        return d1.prepare(query.sql).bind(...query.params);
      });
      const results = await d1.batch(statements);
      return results.map((result, i) => prepared[i]!.mapResult(result, true)) as never;
    },
  };
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Plain HTTP on a real hostname would send invite tokens in clear and use them up for nothing (the
 * browser drops the `Secure` session cookie), so it never reaches the core: reads are redirected to
 * HTTPS, anything else is refused. Loopback hosts stay on HTTP for `wrangler dev`. This belongs in
 * the adapter, not the core: behind a TLS-terminating proxy a Node adapter sees `http:` for every request.
 */
export function plainHttpResponse(request: Request): Response | null {
  const url = new URL(request.url);
  if (url.protocol !== 'http:' || LOOPBACK_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost')) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 403 });
  url.protocol = 'https:';
  return new Response(null, { status: 308, headers: { Location: url.href, 'Cache-Control': 'no-store' } });
}

/** A variable or secret of the Worker's environment; bindings (objects) don't count. */
function stringVar(env: CloudflareEnv, name: string): string | undefined {
  const value: unknown = (env as unknown as Record<string, unknown>)[name];
  return Object.hasOwn(env, name) && typeof value === 'string' ? value : undefined;
}

/** A service binding (another Worker) of the environment; variables and other bindings don't count. */
function serviceBinding(env: CloudflareEnv, name: string): ServiceFetcher | undefined {
  if (!Object.hasOwn(env, name)) return undefined;
  const value: unknown = (env as unknown as Record<string, unknown>)[name];
  if (typeof value !== 'object' || value === null || typeof (value as { fetch?: unknown }).fetch !== 'function') return undefined;
  const binding = value as ServiceFetcher;
  return { fetch: (request) => binding.fetch(request) };
}

/**
 * Creates the Worker entry. Modules are checked right away, so a broken module stops the Worker
 * at startup. The core instance is built lazily on the first request of an isolate (the core then
 * runs pending migrations itself), with module secrets and the service bindings of remote modules read
 * from the Worker's environment (both are fixed per deployment). Plain HTTP is redirected to HTTPS first. Per request it passes the
 * client IP from `CF-Connecting-IP` and `ctx.waitUntil`. Its `scheduled` handler is the tick of module jobs:
 * `"triggers": { "crons": ["* * * * *"] }` in `wrangler.jsonc` calls it once a minute, and it returns
 * at once when no module has a job.
 */
export function createWorker(options: CreateWorkerOptions = {}): ExportedHandler<CloudflareEnv> {
  validateModules(options.modules ?? []);
  const anyJobs = (options.modules ?? []).some((module) => (module.jobs?.length ?? 0) > 0);
  recorded = options;
  let app: HousekeyApp | null = null;
  let live: LivePlatform | undefined;
  const instance = (env: CloudflareEnv): HousekeyApp => {
    if (!app) live = livePlatform(env);
    app ??= createHousekey({
      ...options,
      db: d1Db(env.DB),
      assets: { fetch: (req) => env.ASSETS.fetch(req) },
      config: {
        locale: env.LOCALE,
        setupCode: env.SETUP_CODE,
        secrets: (id) => stringVar(env, id),
        services: (name) => serviceBinding(env, name),
        timeZone: stringVar(env, 'TIMEZONE'),
      },
    });
    return app;
  };

  return {
    scheduled(controller, env, ctx) {
      // The cron fires every minute on every deploy; without jobs, don't spend CPU building the core.
      if (!anyJobs) return;
      const app = instance(env);
      const tick = runScheduled(app, {
        waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise),
        now: controller.scheduledTime,
        pushDeviceLimit: PUSH_LIMITS.cloudflareDevices,
        ...(live ? { live } : {}),
      });
      ctx.waitUntil(tick.catch((err: unknown) => console.error('housekey: scheduled jobs failed', err)));
    },
    async fetch(request, env, ctx) {
      const insecure = plainHttpResponse(request);
      if (insecure) return insecure;
      if (request.headers.has(LIVE_IDENTITY_HEADER)) {
        const headers = new Headers(request.headers);
        headers.delete(LIVE_IDENTITY_HEADER);
        request = new Request(request, { headers });
      }
      const app = instance(env);
      return app.fetch(request, {
        platform: {
          clientIp: request.headers.get('CF-Connecting-IP'),
          waitUntil: (promise) => ctx.waitUntil(promise),
          pushDeviceLimit: PUSH_LIMITS.cloudflareDevices,
          ...(live ? { live } : {}),
        },
      });
    },
  };
}

/**
 * Carries the identity the Worker checked to the object. The object can only be reached through
 * its binding, never from outside, and the Worker removes the header from every incoming request.
 */
const LIVE_IDENTITY_HEADER = 'X-Hk-Live-Identity';
const LIVE_OBJECT_NAME = 'live';
const ALARM_MS = 5 * 60_000;

/** The options of `createWorker`: the Worker entry is evaluated in the object's isolate too, so the object finds the modules here. */
let recorded: CreateWorkerOptions | null = null;

function livePlatform(env: CloudflareEnv): LivePlatform | undefined {
  const namespace = env.HK_LIVE;
  if (!namespace) {
    console.warn('housekey: live updates are off: the HK_LIVE Durable Object binding is missing from wrangler.jsonc (see the starter), so /api/hk/live answers 503 and publish does nothing');
    return undefined;
  }
  const stub = () => namespace.get(namespace.idFromName(LIVE_OBJECT_NAME));
  return {
    accept: (request: Request, identity: LiveIdentity) => {
      const headers = new Headers(request.headers);
      headers.set(LIVE_IDENTITY_HEADER, JSON.stringify(identity));
      return stub().fetch(new Request(request.url, { method: 'GET', headers }));
    },
    publish: async (message: LiveMessage) => {
      await stub().publish(message);
    },
    reset: async () => {
      await stub().reset();
    },
  };
}

function parseIdentity(value: string | null): LiveIdentity | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<LiveIdentity>;
    const ok =
      typeof parsed.personId === 'string' &&
      typeof parsed.sessionId === 'string' &&
      typeof parsed.expiresAt === 'number' &&
      typeof parsed.checkedAt === 'number' &&
      (parsed.resetToken === undefined || typeof parsed.resetToken === 'string') &&
      Array.isArray(parsed.permissions) &&
      parsed.permissions.every((p) => typeof p === 'string');
    return ok ? (parsed as LiveIdentity) : null;
  } catch {
    return null;
  }
}

/**
 * The live hub on Cloudflare: one SQLite-backed Durable Object per instance (reached by
 * `idFromName('live')` on the `HK_LIVE` binding) that stores nothing. Browser sockets use the
 * Hibernation API with the hub's state in their attachment, and `ping` is answered without waking
 * the object; a socket whose browser hasn't pinged for 90 seconds counts as dead. While browser
 * sockets exist, an alarm every 5 minutes checks the sessions behind them and drops dead ones; the
 * alarm and the object's start-up start any wanted source that isn't running. Export it from your Worker entry:
 * `export { HousekeyLive } from '@housekey/cloudflare'`.
 */
export class HousekeyLive extends DurableObject<CloudflareEnv> {
  readonly #hub: LiveHub;
  readonly #sockets = new WeakMap<WebSocket, LiveSocket>();

  constructor(ctx: DurableObjectState, env: CloudflareEnv) {
    super(ctx, env);
    const options = recorded;
    if (!options) throw new Error('housekey: HousekeyLive needs createWorker() in the same Worker entry');
    this.#hub = createLiveHub({
      modules: options.modules ?? [],
      db: d1Db(env.DB),
      secrets: (id) => stringVar(env, id),
      apps: options.apps ?? [],
      pushDeviceLimit: PUSH_LIMITS.cloudflareDevices,
      ...testPushTransportOption(options),
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    for (const ws of ctx.getWebSockets()) this.#hub.restore(this.#wrap(ws));
  }

  #wrap(ws: WebSocket): LiveSocket {
    let socket = this.#sockets.get(ws);
    if (!socket) {
      socket = {
        send: (text) => ws.send(text),
        close: (code, reason) => ws.close(code, reason),
        attachment: () => ws.deserializeAttachment() as unknown,
        attach: (value) => ws.serializeAttachment(value),
        lastPing: () => this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? null,
      };
      this.#sockets.set(ws, socket);
    }
    return socket;
  }

  override async fetch(request: Request): Promise<Response> {
    const identity = parseIdentity(request.headers.get(LIVE_IDENTITY_HEADER));
    if (!identity || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 400 });
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    this.#hub.open(this.#wrap(server), identity);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    this.#hub.message(this.#wrap(ws), message);
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string): void {
    this.#hub.closed(this.#wrap(ws));
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // Already closed.
    }
  }

  override webSocketError(ws: WebSocket): void {
    this.#hub.closed(this.#wrap(ws));
  }

  override async alarm(): Promise<void> {
    await this.#hub.sweep();
    if (this.ctx.getWebSockets().length > 0) await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
  }

  /** An event from a route (RPC). */
  publish(message: LiveMessage): void {
    this.#hub.publish(message);
  }

  /** Closes every socket with 4000 (RPC). */
  reset(): void {
    this.#hub.reset();
  }
}
