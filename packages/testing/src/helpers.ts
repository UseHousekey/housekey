import {
  canonicalTimeZone,
  createHousekey,
  createLiveHub,
  defaultRandom,
  hkSetup,
  instanceTimeZone,
  invites,
  LIVE_PATH,
  livePublisher,
  migrate,
  people,
  readModuleSecrets,
  roles,
  runScheduled,
  SESSION_COOKIE,
  validateModules,
  type HkDb,
  type HousekeyAppEntry,
  type HousekeyApp,
  type HousekeyModule,
  type JobContext,
  type LiveHub,
  type LiveIdentity,
  type LivePlatform,
  type LiveTimers,
  type ServiceContext,
  type ServiceFetcher,
} from '@housekey/core/internal';
import { emptyDb } from '#database';

// node:sqlite, or D1 when the framework's own tests run inside the Workers runtime and swap this module.
export { emptyDb, execute, queryRows } from '#database';

/** The instance's address; requests that change something send it as their `Origin` header. */
export const ORIGIN = 'https://hk.test';

/** The instance's clock: stands still until a test moves it. */
export interface TestClock {
  (): number;
  now: number;
  /** Moves the clock, running the live hub's timers (source restarts, the 60-second linger) that come due on the way. */
  advance(ms: number): void;
}

interface ClockTimer {
  at: number;
  fn: () => void;
}

const clockTimers = new WeakMap<TestClock, LiveTimers>();

export function makeClock(start = Date.UTC(2026, 0, 1)): TestClock {
  const clock = (() => clock.now) as TestClock;
  const timers = new Set<ClockTimer>();
  clock.now = start;
  clock.advance = (ms) => {
    const target = clock.now + ms;
    for (;;) {
      let next: ClockTimer | null = null;
      for (const timer of timers) if (timer.at <= target && (!next || timer.at < next.at)) next = timer;
      if (!next) break;
      timers.delete(next);
      clock.now = Math.max(clock.now, next.at);
      next.fn();
    }
    clock.now = target;
  };
  clockTimers.set(clock, {
    set: (fn, ms) => {
      const timer = { at: clock.now + ms, fn };
      timers.add(timer);
      return timer;
    },
    clear: (handle) => timers.delete(handle as ClockTimer),
  });
  return clock;
}

export async function migratedDb(): Promise<HkDb> {
  const db = await emptyDb();
  await migrate(db);
  return db;
}

export function serviceContext(db: HkDb, clock: () => number = Date.now): ServiceContext {
  return { db, clock, random: defaultRandom };
}

export async function completeSetup(svc: ServiceContext): Promise<void> {
  await svc.db.orm.update(hkSetup).set({ completedAt: svc.clock(), generatedCode: null });
}

/** A Housekey instance under test. */
export interface TestCore {
  app: HousekeyApp;
  /** The instance's database, for checking what a module stored. */
  db: HkDb;
  /** The framework's internal service context; may change in any release. */
  svc: ServiceContext;
  clock: TestClock;
  /** Sends a request; the client IP is `203.0.113.7` unless `platform.clientIp` says otherwise (`null`: unknown). */
  request(path: string, init?: RequestInit, platform?: { clientIp?: string | null }): Promise<Response>;
  /** Every event module routes published with `c.publish`, in order (also those nobody received). Empty it with `published.length = 0`. */
  published: PublishedEvent[];
  /** Live updates of the instance: connect as a person, subscribe and read what arrives. */
  live: TestLive;
  /** Module jobs: run the instance's tick, or one job right away. */
  jobs: TestJobs;
}

export interface TestJobs {
  /**
   * Runs the tick the platform runs once a minute, at `core.clock`'s time: every due job runs, as in
   * production (claims, `every` and `at` in the instance time zone). Resolves with the
   * `<module>/<job>` names that ran, once they finished. Move the clock with `core.clock.advance(ms)`.
   */
  tick(options?: { signal?: AbortSignal }): Promise<string[]>;
  /**
   * Runs one job now, whether or not it is due, with the context the scheduler gives it (`now` is
   * `core.clock`'s time). Its `publish` calls land in `core.published`. Rejects with what the job threw,
   * or before running when a required secret of the module is not set (the instance would skip the job).
   */
  run(moduleId: string, jobId: string, options?: { signal?: AbortSignal }): Promise<void>;
}

/** An event published from a route, with `data` parsed back from JSON. */
export interface PublishedEvent {
  topic: string;
  data: unknown;
  to?: string[];
}

/** A frame the server sent on a live socket: parsed JSON, or the text `pong`. */
export type LiveFrame =
  | { topic: string; reset: true }
  | { topic: string; key?: string; data: unknown }
  | { topic: string; forget: string }
  | { topic: string; error: 'forbidden' | 'unknown_topic' }
  | 'pong';

/** A live socket of a test: what a browser tab would have open. */
export interface TestLiveSocket {
  /** Every frame received so far, in order. */
  frames: LiveFrame[];
  /** The close code and reason once the server closed the socket, else null. */
  closed: { code: number; reason: string } | null;
  subscribe(...topics: string[]): void;
  unsubscribe(...topics: string[]): void;
  /** Sends a raw frame, such as `ping`. */
  send(text: string): void;
  /** Resolves with the first frame, received already or later, that `match` accepts; rejects after `timeoutMs` (1000). */
  waitFor(match: (frame: LiveFrame) => boolean, timeoutMs?: number): Promise<LiveFrame>;
  /** Closes the socket as the browser would. */
  close(): void;
}

export interface TestLive {
  /**
   * Opens a live socket as a signed-in person, through the same checks as a browser's upgrade.
   * Rejects with an `Error` whose `status` is the HTTP status when the server refuses it.
   */
  connect(person: Pick<TestPerson, 'token'>, options?: { origin?: string }): Promise<TestLiveSocket>;
  /** Whether a module's source is running. */
  running(moduleId: string): boolean;
  /** Closes every socket with `4000`, as an access change does. */
  reset(): void;
  /** Stops every source and closes every socket; call it at the end of a test that started a source. */
  close(): void;
}

export interface MakeCoreOptions {
  /** False leaves the instance as freshly installed, waiting for its setup. */
  setupComplete?: boolean;
  locale?: string;
  apps?: readonly HousekeyAppEntry[];
  /** Static files the assets port serves, by path; everything else is a 404. */
  assets?: Record<string, string>;
  setupCode?: string;
  setupCodeSource?: 'cloudflare' | 'server-output';
  modules?: readonly HousekeyModule[];
  /** The environment module secrets are read from, by variable name; nothing is set by default. */
  secrets?: Record<string, string>;
  /** Service bindings by name, as on Cloudflare; without it a `{ binding }` target is refused as on Node. */
  services?: Record<string, ServiceFetcher>;
  /** How remote modules with a URL target reach their service (instead of the network). */
  fetch?: (request: Request) => Promise<Response>;
  /** Reuse a database (and clock) instead of a fresh one, e.g. to model a second isolate. */
  shared?: Pick<TestCore, 'svc' | 'clock'>;
  /** False models a platform without live updates (Cloudflare without its binding). */
  live?: boolean;
  /** The `TIMEZONE` variable; without it daily jobs use the zone stored at setup (none by default: UTC). */
  timeZone?: string;
}

/**
 * Creates an instance with the given modules, on a migrated database, with setup done and a clock the
 * test controls. All instances of a test process share one in-memory database, and every call
 * empties it: use one instance at a time (or `shared`).
 */
export async function makeCore(options: MakeCoreOptions = {}): Promise<TestCore> {
  const clock = options.shared?.clock ?? makeClock();
  const svc = options.shared?.svc ?? serviceContext(await migratedDb(), clock);
  const db = svc.db;
  if (!options.shared && options.setupComplete !== false) await completeSetup(svc);
  const secretSource = (id: string) => (options.secrets && Object.hasOwn(options.secrets, id) ? options.secrets[id] : undefined);
  const app = createHousekey({
    db,
    clock,
    assets: {
      fetch: async (req) => {
        const body = options.assets?.[new URL(req.url).pathname];
        return body === undefined ? new Response('asset-fallback', { status: 404 }) : new Response(body, { status: 200 });
      },
    },
    config: {
      locale: options.locale ?? 'en',
      setupCode: options.setupCode,
      setupCodeSource: options.setupCodeSource,
      secrets: secretSource,
      ...(options.services ? { services: (name: string) => (Object.hasOwn(options.services!, name) ? options.services![name] : undefined) } : {}),
      ...(options.timeZone !== undefined ? { timeZone: options.timeZone } : {}),
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
    apps: options.apps ?? [],
    modules: options.modules ?? [],
  });
  const hub = createLiveHub({
    modules: options.modules ?? [],
    db,
    clock,
    resetMarginMs: 0,
    ...(clockTimers.has(clock) ? { timers: clockTimers.get(clock)! } : {}),
    secrets: secretSource,
  });
  const published: PublishedEvent[] = [];
  const livePlatform = (accept: LivePlatform['accept']): LivePlatform | undefined =>
    options.live === false
      ? undefined
      : {
          accept,
          publish: async (message) => {
            hub.publish(message);
          },
          reset: async () => hub.reset(),
        };
  const refuse: LivePlatform['accept'] = async () => new Response(null, { status: 400 });
  const recordingLive = (accept: LivePlatform['accept']): LivePlatform | undefined => {
    const live = livePlatform(accept);
    if (live) {
      const publish = live.publish;
      live.publish = (message) => {
        published.push({ topic: message.topic, data: JSON.parse(message.data) as unknown, ...(message.to ? { to: message.to } : {}) });
        return publish(message);
      };
    }
    return live;
  };
  const send = async (path: string, init: RequestInit | undefined, clientIp: string | null | undefined, accept: LivePlatform['accept']): Promise<Response> => {
    const live = recordingLive(accept);
    return app.fetch(new Request(ORIGIN + path, init), {
      platform: { clientIp: clientIp === undefined ? '203.0.113.7' : clientIp, waitUntil: () => {}, ...(live ? { live } : {}) },
    });
  };
  return {
    app,
    db,
    svc,
    clock,
    request: (path, init, platform) => send(path, init, platform?.clientIp, refuse),
    published,
    live: {
      async connect(person, connectOptions = {}) {
        let socket: TestLiveSocket | null = null;
        const res = await send(
          LIVE_PATH,
          { headers: { ...cookieHeader(person.token), Origin: connectOptions.origin ?? ORIGIN, Upgrade: 'websocket', Connection: 'Upgrade' } },
          undefined,
          async (_request, identity) => {
            socket = testSocket(hub, identity);
            return new Response(null, { status: 204 });
          },
        );
        if (!socket) throw Object.assign(new Error(`the live upgrade was refused with ${res.status}`), { status: res.status });
        return socket;
      },
      running: (moduleId) => hub.running(moduleId),
      reset: () => hub.reset(),
      close: () => hub.close(),
    },
    jobs: {
      async tick(tickOptions = {}) {
        const live = recordingLive(refuse);
        const pending: Promise<unknown>[] = [];
        const ran = await runScheduled(app, {
          waitUntil: (promise) => pending.push(promise),
          ...(live ? { live } : {}),
          ...(tickOptions.signal ? { signal: tickOptions.signal } : {}),
        });
        await Promise.allSettled(pending);
        return ran;
      },
      async run(moduleId, jobId, runOptions = {}) {
        const registered = validateModules(options.modules ?? []);
        const module = registered.find((r) => r.module.id === moduleId)?.module;
        const job = module?.jobs?.find((j) => j.id === jobId);
        if (!module || !job) throw new Error(`module "${moduleId}" has no job "${jobId}"`);
        const read = readModuleSecrets(registered, secretSource);
        const unset = read.missing.get(moduleId);
        if (unset) throw new Error(`module "${moduleId}" is not configured: secret ${unset.join(', ')} not set, so the instance would not run its jobs`);
        const secrets = read.values.get(moduleId) ?? {};
        const zone = await instanceTimeZone(db, canonicalTimeZone(options.timeZone));
        const live = recordingLive(refuse);
        const pending: Promise<unknown>[] = [];
        const ctx: JobContext = {
          secrets,
          db,
          publish: livePublisher(module, live, (promise) => pending.push(promise), false),
          now: clock(),
          timeZone: zone.zone,
          signal: runOptions.signal ?? new AbortController().signal,
        };
        await job.run(ctx);
        await Promise.allSettled(pending);
      },
    },
  };
}

/** The `Authorization` header another system sends to a route guarded by a secret. */
export function bearerHeader(value: string): Record<string, string> {
  return { Authorization: `Bearer ${value}` };
}

export interface SecretRouteRequest {
  /** The secret value to send as `Authorization: Bearer …`; leave it out to send none. */
  bearer?: string;
  /** `POST` by default. */
  method?: string;
  /** Sent as a JSON body with `Content-Type: application/json`. */
  json?: unknown;
  headers?: Record<string, string>;
  /** The caller's address, for the rate limit; `203.0.113.7` by default. */
  clientIp?: string | null;
}

/**
 * Calls a route guarded by a secret as another system would: no cookie and no `Origin`, the secret
 * (when given) as a bearer value.
 */
export function callSecretRoute(core: TestCore, path: string, request: SecretRouteRequest = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(request.bearer !== undefined ? bearerHeader(request.bearer) : {}), ...request.headers };
  const init: RequestInit = { method: request.method ?? 'POST', headers };
  if (request.json !== undefined) {
    headers['Content-Type'] ??= 'application/json';
    init.body = JSON.stringify(request.json);
  }
  return core.request(path, init, request.clientIp === undefined ? {} : { clientIp: request.clientIp });
}

function testSocket(hub: LiveHub, identity: LiveIdentity): TestLiveSocket {
  const waiters = new Set<() => void>();
  let attachment: unknown = null;
  const socket: TestLiveSocket = {
    frames: [],
    closed: null,
    subscribe: (...topics) => socket.send(JSON.stringify({ subscribe: topics })),
    unsubscribe: (...topics) => socket.send(JSON.stringify({ unsubscribe: topics })),
    send: (text) => {
      if (!socket.closed) hub.message(server, text);
    },
    waitFor(match, timeoutMs = 1000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          const found = socket.frames.find(match);
          if (found === undefined) return false;
          clearTimeout(timer);
          waiters.delete(check);
          resolve(found);
          return true;
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`no matching live frame within ${timeoutMs} ms; received ${JSON.stringify(socket.frames)}`));
        }, timeoutMs);
        if (!check()) waiters.add(check);
      });
    },
    close: () => {
      if (socket.closed) return;
      socket.closed = { code: 1000, reason: '' };
      hub.closed(server);
    },
  };
  const server = {
    send: (text: string) => {
      socket.frames.push(text === 'pong' ? 'pong' : (JSON.parse(text) as LiveFrame));
      for (const check of [...waiters]) check();
    },
    close: (code: number, reason: string) => {
      socket.closed ??= { code, reason };
    },
    attachment: () => attachment,
    attach: (value: unknown) => {
      attachment = value;
    },
  };
  hub.open(server, identity);
  return socket;
}

/** The `Cookie` header of a signed-in person. */
export function cookieHeader(token: string): Record<string, string> {
  return { Cookie: `${SESSION_COOKIE}=${token}` };
}

export function postJoin(core: TestCore, token: string, headers: Record<string, string> = {}) {
  return core.request(`/join/${token}`, { method: 'POST', headers: { Origin: ORIGIN, ...headers } });
}

export function sessionTokenFrom(response: Response): string {
  const cookie = response.headers.get('Set-Cookie') ?? '';
  const match = new RegExp(`^${SESSION_COOKIE}=([^;]+)`).exec(cookie);
  if (!match) throw new Error(`No session cookie in ${cookie}`);
  return match[1]!;
}

export interface TestPerson {
  personId: string;
  /** Session token, for `cookieHeader`. */
  token: string;
}

export interface JoinOptions {
  /** Permissions the person gets, such as `notes.read`; none by default. */
  permissions?: readonly string[];
  /** The person's settings, as modules and apps see them. */
  settings?: Record<string, unknown>;
}

/** Creates a person, invites them and joins as them, returning their session token. */
export async function joinAs(core: TestCore, name: string, options: JoinOptions = {}): Promise<TestPerson> {
  const person = await people.createPerson(core.svc, { name, ...(options.settings ? { settings: options.settings } : {}) });
  if (options.permissions?.length) {
    const role = await roles.createRole(core.svc, { name: `test ${person.id}`, permissions: options.permissions });
    await roles.assignRole(core.svc, person.id, role.id);
  }
  const invite = await invites.createInvite(core.svc, person.id);
  const res = await postJoin(core, invite.token);
  if (res.status !== 303) throw new Error(`join failed with ${res.status}`);
  return { personId: person.id, token: sessionTokenFrom(res) };
}
