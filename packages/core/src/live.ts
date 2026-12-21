import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import type { HousekeyAppEntry } from './apps.js';
import type { HkDb } from './db.js';
import { hkPerson, hkSession } from './schema.js';
import { DAY_MS } from './services/context.js';
import { PERMISSION_PATTERN } from './services/permissions.js';
import { notifier, pushBudget, type Notifier, type Notify } from './notify.js';
import { SIGNED_IN, type HousekeyModule, type LocalText, type SecretSource } from './modules.js';

function randomToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The WebSocket endpoint apps subscribe on. */
export const LIVE_PATH = '/api/hk/live';

/** Limits of live updates. */
export const LIVE_LIMITS = {
  /** Largest `data` of one message, as JSON in UTF-8 bytes. */
  messageBytes: 65_536,
  /** Kept values per topic. */
  keysPerTopic: 2_000,
  /** Longest key of a kept value, in characters. */
  keyLength: 256,
  socketsPerSession: 8,
  topicsPerSocket: 32,
  /** Largest frame a browser may send, in UTF-8 bytes. */
  frameBytes: 4_096,
  /** Frames a browser may send per `frameWindowMs`. */
  framesPerWindow: 20,
  frameWindowMs: 10_000,
  /** Subscriptions per socket per minute, each answered with a reset marker and the topic's kept values. */
  replaysPerMinute: 64,
  /** Bytes waiting to be sent to a socket, where the platform tells, beyond which the browser counts as not reading. */
  bufferedBytes: 1_048_576,
  /** A socket that sent nothing, not even a ping, for this long counts as dead, where the platform can tell (Cloudflare). */
  silentMs: 90_000,
  /** A socket older than this is closed with `4000` before its next message, so it reconnects and is checked again. */
  maxSocketAgeMs: DAY_MS,
  /** How long a source keeps running after the last subscriber left. */
  lingerMs: 60_000,
  /** Longest wait before a source that ended or failed is started again. */
  maxRestartDelayMs: 60_000,
} as const;

/** Close codes of `/api/hk/live`. */
export const LIVE_CLOSE = {
  /** Reconnect now: access changed, or the socket reached its maximum age. */
  reconnect: 4000,
  /** The session is no longer valid. */
  unauthorized: 4401,
  /** Too many sockets, topics or frames. */
  tooMany: 4429,
  /** The server shuts down. */
  goingAway: 1001,
  /** A frame that isn't part of the protocol. */
  badFrame: 1008,
  /** The server couldn't store the socket's state. */
  failed: 1011,
} as const;

/** A topic a module declares. */
export interface LiveTopic {
  /** `<module id>.<name>`, with the characters of a permission id. */
  id: string;
  /** A permission the module declares, or `"signed-in"`: who may subscribe and receive its messages. */
  permission: string;
  /** What the topic carries, for people reading the module's code; not shown anywhere. */
  description?: LocalText;
}

/** What a module's `source` gets. */
export interface LiveSourceContext {
  /**
   * Sends `data` to everyone subscribed to `topic` (one of this module's topics) who holds its
   * permission. With `key`, the message is also kept as the latest value for that key: a new
   * subscriber gets every kept value right after its reset marker. `data` must be JSON-serialisable,
   * at most 64 KB as JSON; a key has 1 to 256 characters and a topic keeps at most 2,000 keys. Never
   * throws, as it is mostly called from event listeners: a message that breaks one of these rules is
   * dropped and logged, once per topic. Does nothing once `signal` is aborted.
   */
  publish(topic: string, data: unknown, options?: { key?: string }): void;
  /** Drops the kept value for `key` and tells subscribers to forget it. Never throws, like `publish`. */
  forget(topic: string, key: string): void;
  /**
   * The keys `topic` keeps values for, including those an earlier run published. After
   * reconnecting to another service, forget the kept keys your new snapshot no longer has.
   */
  kept(topic: string): string[];
  /** Aborted when nobody has been subscribed for 60 seconds, or when the server shuts down. Stop then. */
  signal: AbortSignal;
  /** This module's declared secrets by id, frozen. Never put a value in a message or a log line. */
  secrets: Readonly<Record<string, string>>;
  db: HkDb;
  /**
   * Sends a notification to people's phones and computers, as `c.notify` in a route does. Never
   * throws or rejects, like `publish`: wrong options are logged and nothing is sent.
   */
  notify: Notify;
}

/** A module's live updates. */
export interface ModuleLive {
  /** Fixed at startup, like permissions. */
  topics: readonly LiveTopic[];
  /**
   * Runs while at least one browser is subscribed to one of the module's topics, for example a
   * connection to another service whose changes it publishes. It should only return once `signal`
   * is aborted: when it returns or throws earlier, it is logged and started again after 1, 2, 4 …
   * up to 60 seconds. Kept values stay meanwhile, so a restarted source publishes every value again
   * and forgets (see `kept`) the ones that are gone. A run that ignores `signal` keeps running next
   * to the new one.
   */
  source?(ctx: LiveSourceContext): Promise<void>;
}

/** Who a live socket belongs to: the person the session views (as `/api/me`). */
export interface LiveIdentity {
  personId: string;
  sessionId: string;
  /** When the session expires, in milliseconds since the epoch. */
  expiresAt: number;
  permissions: string[];
  /** When the core started checking the session: a socket checked before the latest reset is sent away with `4000`. */
  checkedAt: number;
  /**
   * The token of the reset the browser was sent away with (`?reset=` on the upgrade). It only
   * becomes known with that reset, so a check that carries the latest one started after it.
   */
  resetToken?: string;
}

/** An event published from a route: `data` is JSON text; `to` limits it to these person ids. */
export interface LiveMessage {
  topic: string;
  data: string;
  to?: string[];
}

/** What an adapter provides for live updates (`platform.live`). */
export interface LivePlatform {
  /** Completes a WebSocket upgrade the core has checked, for `identity`. */
  accept(request: Request, identity: LiveIdentity): Promise<Response>;
  publish(message: LiveMessage): Promise<void>;
  /** Closes every socket with `4000`, so each reconnects and is checked again. */
  reset(): Promise<void>;
}

/** A browser socket as the hub sees it. The attachment is the hub's state of the socket, as JSON-able value. */
export interface LiveSocket {
  send(text: string): void;
  close(code: number, reason: string): void;
  attachment(): unknown;
  attach(value: unknown): void;
  /** Bytes waiting to be sent, where the platform tells. */
  bufferedAmount?(): number;
  /** When the platform last answered the browser's `ping` without the hub, or `null` if it never did, where it answers pings itself. */
  lastPing?(): number | null;
}

export interface LiveTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}


const realTimers: LiveTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const encoder = new TextEncoder();
const byteLength = (text: string) => (text.length * 3 <= LIVE_LIMITS.frameBytes ? text.length : encoder.encode(text).byteLength);

/** Checks a module's `live` field; called by `validateModules()`. */
export function checkLive(module: HousekeyModule, fail: (message: string) => void, declared: ReadonlySet<string>): void {
  const live = module.live as unknown;
  if (live === undefined) return;
  if (module.remote !== undefined) {
    fail("a remote module can't declare live: its code runs in another service");
    return;
  }
  if (typeof live !== 'object' || live === null) {
    fail('live must be { topics, source? }');
    return;
  }
  const { topics, source } = live as Partial<ModuleLive>;
  if (!Array.isArray(topics)) fail('live.topics must be a list');
  const seen = new Set<string>();
  for (const topic of Array.isArray(topics) ? (topics as unknown[]) : []) {
    if (typeof topic !== 'object' || topic === null) {
      fail('each live topic must be { id, permission, description? }');
      continue;
    }
    const { id, permission, description } = topic as Partial<LiveTopic>;
    if (typeof id !== 'string' || !PERMISSION_PATTERN.test(id)) fail(`live topic "${String(id)}" must use lower-case letters, digits and . _ : - only, at most 64 characters`);
    else if (!id.startsWith(`${module.id}.`) || id === `${module.id}.`) fail(`live topic "${id}" must start with "${module.id}." followed by a name`);
    else if (seen.has(id)) fail(`live topic "${id}" is declared twice`);
    else seen.add(id);
    if (permission !== SIGNED_IN && !declared.has(permission as string)) {
      fail(`live topic "${String(id)}": permission "${String(permission)}" is not declared by the module (or use "${SIGNED_IN}")`);
    }
    if (description !== undefined && !(typeof description === 'string' ? description.trim() !== '' : typeof description === 'object' && description !== null && typeof description.en === 'string')) {
      fail(`live topic "${String(id)}": description must be a non-empty string or { en: "…", … }`);
    }
  }
  if (source !== undefined && typeof source !== 'function') fail('live.source must be a function');
}

/** Serialises `data` for a message, enforcing the size limit. */
export function liveData(data: unknown): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(data);
  } catch (err) {
    throw new TypeError(`live data must be JSON-serialisable: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (json === undefined) throw new TypeError('live data must be JSON-serialisable (not undefined or a function)');
  if (json.length > LIVE_LIMITS.messageBytes || encoder.encode(json).byteLength > LIVE_LIMITS.messageBytes) {
    throw new RangeError(`live data is larger than ${LIVE_LIMITS.messageBytes} bytes as JSON`);
  }
  return json;
}

/**
 * The `publish` of module code that sends events (routes). An undeclared topic or a malformed `to`
 * throws, so the mistake surfaces in the first test; data that is too large or not JSON is logged
 * and dropped, because it is usually sent after a write that must not turn into an error. Hands
 * the message to the platform through `waitUntil`. Does nothing without a live platform or while
 * `skip` is set (view-as).
 */
export function livePublisher(
  module: HousekeyModule,
  live: LivePlatform | undefined,
  waitUntil: (promise: Promise<unknown>) => void,
  skip: boolean,
): (topic: string, data: unknown, options?: { to?: readonly string[] }) => void {
  const topics = new Set((module.live?.topics ?? []).map((t) => t.id));
  return (topic, data, options = {}) => {
    if (!topics.has(topic)) throw new TypeError(`module ${module.id} declares no live topic "${String(topic)}"`);
    const to = options.to;
    if (to !== undefined && (!Array.isArray(to) || to.some((id) => typeof id !== 'string'))) throw new TypeError('to must be a list of person ids');
    let json: string;
    try {
      json = liveData(data);
    } catch (err) {
      console.error(`housekey: module ${module.id}: live message to ${topic} dropped:`, err instanceof Error ? err.message : err);
      return;
    }
    if (skip || !live || (to !== undefined && to.length === 0)) return;
    const message: LiveMessage = to === undefined ? { topic, data: json } : { topic, data: json, to: [...to] };
    waitUntil(live.publish(message).catch((err: unknown) => console.error(`housekey: module ${module.id}: publishing to ${topic} failed`, err)));
  };
}

interface Topic {
  id: string;
  index: number;
  permission: string;
  source: Source;
}

interface Run {
  controller: AbortController;
  startedAt: number;
}

interface Source {
  module: HousekeyModule;
  topics: Topic[];
  secrets: Readonly<Record<string, string>>;
  redact: (err: unknown) => unknown;
  /** Configured and has a `source` function. */
  runnable: boolean;
  run: Run | null;
  restartTimer: unknown;
  lingerTimer: unknown;
  /** Restarts in a row without a run of at least the linger time in between. */
  failures: number;
  /** Topics a dropped message was already logged for. */
  warned: Set<string>;
}

interface SocketState {
  personId: string;
  sessionId: string;
  expiresAt: number;
  openedAt: number;
  /** When the hub last heard from the browser. */
  seenAt: number;
  /** Topic indexes the identity may subscribe to. */
  allowed: Set<number>;
  topics: Set<number>;
  frames: number[];
  replays: number[];
}

/** The state kept with a socket, short because Cloudflare allows 2 KB per socket. */
interface Attachment {
  p: string;
  s: string;
  e: number;
  o: number;
  a: number[];
  t: number[];
}

export interface LiveHubOptions {
  modules: readonly HousekeyModule[];
  /** Each module's own secrets, by module id. */
  secrets: ReadonlyMap<string, Readonly<Record<string, string>>>;
  /** Modules with a secret that isn't set: their sources don't run. */
  unconfigured: ReadonlySet<string>;
  db: HkDb;
  /** For each module, its error redaction. */
  redactor: (moduleId: string) => (err: unknown) => unknown;
  clock?: () => number;
  timers?: LiveTimers;
  /** Resolves which of these session ids are still valid; by default from the database. */
  checkSessions?: (ids: string[]) => Promise<Set<string>>;
  /**
   * How long after a reset an identity still counts as checked before it, for adapters whose core
   * runs on another machine with its own clock. 2 seconds by default.
   */
  resetMarginMs?: number;
  /** Sends what sources `notify`. */
  notifier?: Notifier;
  /** Devices one `notify` call of a source may send to; unlimited when absent. */
  pushDeviceLimit?: number;
}

/** Session ids, out of `ids`, that are neither revoked nor expired and whose person isn't disabled. */
export async function validSessions(db: HkDb, ids: string[], now: number): Promise<Set<string>> {
  const valid = new Set<string>();
  // D1 allows 100 bound parameters per query.
  for (let i = 0; i < ids.length; i += 50) {
    const rows = await db.orm
      .select({ id: hkSession.id })
      .from(hkSession)
      .innerJoin(hkPerson, eq(hkPerson.id, hkSession.personId))
      .where(and(inArray(hkSession.id, ids.slice(i, i + 50)), isNull(hkSession.revokedAt), gt(hkSession.expiresAt, now), isNull(hkPerson.disabledAt)));
    for (const row of rows) valid.add(row.id);
  }
  return valid;
}

/**
 * The platform-neutral live hub: subscriptions, kept values, permission checks per topic and per
 * recipient, limits, the sources' lifecycle and resets. An adapter feeds it socket events and
 * calls `publish`, `reset` and `sweep`; it never touches a platform API itself.
 */
export class LiveHub {
  readonly #topics: Topic[] = [];
  readonly #byId = new Map<string, Topic>();
  readonly #sources: Source[] = [];
  readonly #sockets = new Map<LiveSocket, SocketState>();
  /** By topic index: key → message frame. */
  readonly #kept = new Map<number, Map<string, string>>();
  readonly #clock: () => number;
  readonly #timers: LiveTimers;
  readonly #db: HkDb;
  readonly #notifier: Notifier | undefined;
  readonly #pushDeviceLimit: number | undefined;
  readonly #checkSessions: (ids: string[]) => Promise<Set<string>>;
  readonly #resetMargin: number;
  #resetAt = Number.NEGATIVE_INFINITY;
  #resetToken: string | null = null;
  #closed = false;

  constructor(options: LiveHubOptions) {
    this.#clock = options.clock ?? Date.now;
    this.#timers = options.timers ?? realTimers;
    this.#db = options.db;
    this.#notifier = options.notifier;
    this.#pushDeviceLimit = options.pushDeviceLimit;
    this.#checkSessions = options.checkSessions ?? ((ids) => validSessions(options.db, ids, this.#clock()));
    this.#resetMargin = options.resetMarginMs ?? 2_000;
    for (const module of options.modules) {
      if (!module.live) continue;
      const source: Source = {
        module,
        topics: [],
        secrets: options.secrets.get(module.id) ?? Object.freeze({}),
        redact: options.redactor(module.id),
        runnable: typeof module.live.source === 'function' && !options.unconfigured.has(module.id),
        run: null,
        restartTimer: null,
        lingerTimer: null,
        failures: 0,
        warned: new Set(),
      };
      for (const declared of module.live.topics) {
        const topic: Topic = { id: declared.id, index: this.#topics.length, permission: declared.permission, source };
        this.#topics.push(topic);
        this.#byId.set(topic.id, topic);
        source.topics.push(topic);
      }
      this.#sources.push(source);
    }
  }


  /** Whether a module's source is running now. */
  running(moduleId: string): boolean {
    return this.#sources.some((s) => s.module.id === moduleId && s.run !== null);
  }

  /**
   * Takes a socket the core accepted for `identity`. An identity checked before the latest reset
   * (within the margin, unless it carries that reset's token) gets `4000` with the token, so it is
   * checked again; a session with too many sockets gets `4429`, after its dead sockets are dropped.
   */
  open(socket: LiveSocket, identity: LiveIdentity): void {
    if (this.#closed) {
      socket.close(LIVE_CLOSE.goingAway, 'shutting down');
      return;
    }
    // The access in the identity may predate a change that the reset was for.
    const fresh = this.#resetToken !== null && identity.resetToken === this.#resetToken;
    if (identity.checkedAt < this.#resetAt + this.#resetMargin && !fresh) {
      socket.close(LIVE_CLOSE.reconnect, this.#resetReason());
      return;
    }
    const now = this.#clock();
    const granted = new Set(identity.permissions);
    const allowed = new Set(this.#topics.filter((t) => t.permission === SIGNED_IN || granted.has(t.permission)).map((t) => t.index));
    const state: SocketState = {
      personId: identity.personId,
      sessionId: identity.sessionId,
      expiresAt: identity.expiresAt,
      openedAt: now,
      seenAt: now,
      allowed,
      topics: new Set(),
      frames: [],
      replays: [],
    };
    let sameSession = 0;
    for (const [other, otherState] of [...this.#sockets]) {
      if (otherState.sessionId !== state.sessionId) continue;
      if (this.#silent(other, otherState, now)) this.#drop(other, LIVE_CLOSE.goingAway, 'silent');
      else sameSession++;
    }
    if (sameSession >= LIVE_LIMITS.socketsPerSession) {
      socket.close(LIVE_CLOSE.tooMany, 'too many sockets');
      return;
    }
    this.#sockets.set(socket, state);
    this.#persist(socket, state);
  }

  /** Takes back a socket that outlived the hub's memory (Cloudflare hibernation), from its attachment. */
  restore(socket: LiveSocket): void {
    if (this.#sockets.has(socket)) return;
    const a = socket.attachment() as Attachment | null;
    if (!a || typeof a.p !== 'string' || typeof a.s !== 'string' || !Array.isArray(a.a) || !Array.isArray(a.t)) {
      socket.close(LIVE_CLOSE.reconnect, 'reconnect');
      return;
    }
    const valid = (i: number) => Number.isInteger(i) && i >= 0 && i < this.#topics.length;
    this.#sockets.set(socket, {
      personId: a.p,
      sessionId: a.s,
      expiresAt: a.e,
      openedAt: a.o,
      seenAt: this.#clock(),
      allowed: new Set(a.a.filter(valid)),
      topics: new Set(a.t.filter(valid)),
      frames: [],
      replays: [],
    });
    this.#updateSources();
  }

  /** A frame from a browser. */
  message(socket: LiveSocket, data: string | ArrayBuffer): void {
    const state = this.#sockets.get(socket);
    if (!state) return;
    if (typeof data !== 'string') {
      this.#drop(socket, LIVE_CLOSE.badFrame, 'text frames only');
      return;
    }
    if (byteLength(data) > LIVE_LIMITS.frameBytes) {
      this.#drop(socket, LIVE_CLOSE.tooMany, 'frame too large');
      return;
    }
    const now = this.#clock();
    state.seenAt = now;
    state.frames = state.frames.filter((t) => now - t < LIVE_LIMITS.frameWindowMs);
    state.frames.push(now);
    if (state.frames.length > LIVE_LIMITS.framesPerWindow) {
      this.#drop(socket, LIVE_CLOSE.tooMany, 'too many frames');
      return;
    }
    if (data === 'ping') {
      this.#send(socket, state, 'pong');
      return;
    }
    let frame: unknown;
    try {
      frame = JSON.parse(data);
    } catch {
      frame = null;
    }
    const list = (value: unknown) => (Array.isArray(value) && value.every((v) => typeof v === 'string') ? (value as string[]) : null);
    const body = typeof frame === 'object' && frame !== null && !Array.isArray(frame) ? (frame as Record<string, unknown>) : null;
    const keys = body ? Object.keys(body) : [];
    const subscribe = keys.length === 1 && keys[0] === 'subscribe' ? list(body!.subscribe) : null;
    const unsubscribe = keys.length === 1 && keys[0] === 'unsubscribe' ? list(body!.unsubscribe) : null;
    const ids = subscribe ?? unsubscribe;
    if (!ids) {
      this.#drop(socket, LIVE_CLOSE.badFrame, 'unknown frame');
      return;
    }
    if (ids.length > LIVE_LIMITS.topicsPerSocket) {
      this.#drop(socket, LIVE_CLOSE.tooMany, 'too many topics');
      return;
    }
    if (subscribe) this.#subscribe(socket, state, [...new Set(ids)]);
    else this.#unsubscribe(socket, state, ids);
  }

  /** The socket closed or failed. */
  closed(socket: LiveSocket): void {
    if (this.#sockets.delete(socket)) this.#updateSources();
  }

  /** An event from a route: to every subscriber with the topic's permission, and only to `to` when given. */
  publish(message: LiveMessage): void {
    const topic = this.#byId.get(message.topic);
    if (!topic || typeof message.data !== 'string') return;
    const to = message.to ? new Set(message.to) : null;
    this.#deliver(topic, `{"topic":${JSON.stringify(topic.id)},"data":${message.data}}`, to);
  }

  /**
   * Closes every socket with `4000`, so each reconnects and is checked again; a socket whose
   * identity was checked before now is sent away the same way when it arrives. The close reason,
   * `reconnect <token>`, carries a new random token: a browser that comes back with it was checked
   * after this reset, so it is let in at once, without waiting out the margin.
   */
  reset(): void {
    this.#resetAt = this.#clock();
    this.#resetToken = randomToken();
    const reason = this.#resetReason();
    for (const socket of [...this.#sockets.keys()]) this.#drop(socket, LIVE_CLOSE.reconnect, reason, false);
    this.#updateSources();
  }

  /**
   * Housekeeping for a timer: closes sockets past their maximum age (`4000`), dead ones where the
   * platform can tell, and those whose session expired, was revoked or whose person was disabled
   * (`4401`), then starts any wanted source that isn't running.
   */
  async sweep(): Promise<void> {
    const now = this.#clock();
    for (const [socket, state] of [...this.#sockets]) {
      if (now >= state.expiresAt) this.#drop(socket, LIVE_CLOSE.unauthorized, 'session ended', false);
      else if (now - state.openedAt >= LIVE_LIMITS.maxSocketAgeMs) this.#drop(socket, LIVE_CLOSE.reconnect, 'reconnect', false);
      else if (this.#silent(socket, state, now)) this.#drop(socket, LIVE_CLOSE.goingAway, 'silent', false);
    }
    const ids = [...new Set([...this.#sockets.values()].map((s) => s.sessionId))];
    if (ids.length > 0) {
      let valid: Set<string> | null = null;
      try {
        valid = await this.#checkSessions(ids);
      } catch (err) {
        console.error('housekey: live: checking sessions failed', err);
      }
      if (valid) {
        for (const [socket, state] of [...this.#sockets]) {
          if (!valid.has(state.sessionId)) this.#drop(socket, LIVE_CLOSE.unauthorized, 'session ended', false);
        }
      }
    }
    this.#updateSources();
  }


  /** Shutdown: stops every source and closes every socket with `code`. */
  close(code: number = LIVE_CLOSE.goingAway): void {
    this.#closed = true;
    for (const socket of [...this.#sockets.keys()]) this.#drop(socket, code, 'shutting down', false);
    for (const source of this.#sources) this.#stop(source);
  }

  /** Stores the socket's state with it; a socket whose state can't be stored would lose its topics after hibernation, so it is closed. */
  #persist(socket: LiveSocket, state: SocketState): boolean {
    const attachment: Attachment = { p: state.personId, s: state.sessionId, e: state.expiresAt, o: state.openedAt, a: [...state.allowed], t: [...state.topics] };
    try {
      socket.attach(attachment);
      return true;
    } catch (err) {
      console.error('housekey: live: storing the socket state failed', err);
      this.#drop(socket, LIVE_CLOSE.failed, 'state not stored');
      return false;
    }
  }

  #silent(socket: LiveSocket, state: SocketState, now: number): boolean {
    const ping = socket.lastPing?.();
    if (ping === undefined) return false;
    return now - Math.max(state.seenAt, ping ?? 0) >= LIVE_LIMITS.silentMs;
  }

  #subscribe(socket: LiveSocket, state: SocketState, ids: string[]): void {
    const replays: Topic[] = [];
    for (const id of ids) {
      const topic = this.#byId.get(id);
      if (!topic) {
        if (!this.#send(socket, state, JSON.stringify({ topic: id, error: 'unknown_topic' }))) return;
        continue;
      }
      if (!state.allowed.has(topic.index)) {
        if (!this.#send(socket, state, JSON.stringify({ topic: id, error: 'forbidden' }))) return;
        continue;
      }
      if (state.topics.has(topic.index)) continue;
      if (state.topics.size >= LIVE_LIMITS.topicsPerSocket) {
        this.#drop(socket, LIVE_CLOSE.tooMany, 'too many topics');
        return;
      }
      state.topics.add(topic.index);
      replays.push(topic);
    }
    if (replays.length === 0) return;
    const now = this.#clock();
    state.replays = state.replays.filter((t) => now - t < 60_000);
    if (state.replays.length + replays.length > LIVE_LIMITS.replaysPerMinute) {
      this.#drop(socket, LIVE_CLOSE.tooMany, 'too many subscriptions');
      return;
    }
    state.replays.push(...replays.map(() => now));
    if (!this.#persist(socket, state)) return;
    for (const topic of replays) {
      if (!this.#send(socket, state, `{"topic":${JSON.stringify(topic.id)},"reset":true}`)) return;
      for (const frame of this.#kept.get(topic.index)?.values() ?? []) if (!this.#send(socket, state, frame)) return;
    }
    this.#updateSources();
  }

  #unsubscribe(socket: LiveSocket, state: SocketState, ids: string[]): void {
    for (const id of ids) {
      const topic = this.#byId.get(id);
      if (topic) state.topics.delete(topic.index);
    }
    if (this.#persist(socket, state)) this.#updateSources();
  }

  /**
   * Sends one frame, unless the session expired (`4401`), the socket is too old (`4000`) or the
   * browser doesn't read what it is sent (`4429`).
   */
  #send(socket: LiveSocket, state: SocketState, frame: string, update = true): boolean {
    const now = this.#clock();
    if (now >= state.expiresAt) {
      this.#drop(socket, LIVE_CLOSE.unauthorized, 'session ended', update);
      return false;
    }
    if (now - state.openedAt >= LIVE_LIMITS.maxSocketAgeMs) {
      this.#drop(socket, LIVE_CLOSE.reconnect, 'reconnect', update);
      return false;
    }
    if ((socket.bufferedAmount?.() ?? 0) > LIVE_LIMITS.bufferedBytes) {
      this.#drop(socket, LIVE_CLOSE.tooMany, 'not reading', update);
      return false;
    }
    try {
      socket.send(frame);
      return true;
    } catch {
      this.#drop(socket, LIVE_CLOSE.goingAway, 'send failed', update);
      return false;
    }
  }

  #resetReason(): string {
    return this.#resetToken === null ? 'reconnect' : `reconnect ${this.#resetToken}`;
  }

  #drop(socket: LiveSocket, code: number, reason: string, update = true): void {
    if (!this.#sockets.delete(socket)) return;
    try {
      socket.close(code, reason);
    } catch {
      // Already closed.
    }
    if (update) this.#updateSources();
  }

  #deliver(topic: Topic, frame: string, to: Set<string> | null): void {
    let dropped = false;
    for (const [socket, state] of [...this.#sockets]) {
      if (!state.topics.has(topic.index) || !state.allowed.has(topic.index)) continue;
      if (to && !to.has(state.personId)) continue;
      if (!this.#send(socket, state, frame, false)) dropped = true;
    }
    if (dropped) this.#updateSources();
  }

  #wanted(source: Source): boolean {
    for (const state of this.#sockets.values()) {
      for (const topic of source.topics) if (state.topics.has(topic.index)) return true;
    }
    return false;
  }

  #updateSources(): void {
    if (this.#closed) return;
    for (const source of this.#sources) {
      if (!source.runnable) continue;
      if (this.#wanted(source)) {
        if (source.lingerTimer !== null) {
          this.#timers.clear(source.lingerTimer);
          source.lingerTimer = null;
        }
        if (source.run === null && source.restartTimer === null) this.#start(source);
      } else if ((source.run !== null || source.restartTimer !== null) && source.lingerTimer === null) {
        source.lingerTimer = this.#timers.set(() => {
          source.lingerTimer = null;
          if (!this.#wanted(source)) this.#stop(source);
        }, LIVE_LIMITS.lingerMs);
      }
    }
  }

  #start(source: Source): void {
    const run: Run = { controller: new AbortController(), startedAt: this.#clock() };
    source.run = run;
    const active = () => source.run === run && !run.controller.signal.aborted;
    // Sources call these from event listeners, where an exception escapes the run: on Node it would stop the server.
    const guarded = (topicId: unknown, fn: () => void) => {
      try {
        fn();
      } catch (err) {
        const id = String(topicId);
        if (source.warned.has(id)) return;
        source.warned.add(id);
        console.error(`housekey: module ${source.module.id}: live message to ${id} dropped:`, source.redact(err));
      }
    };
    // A source runs for a long time; each of its calls gets its own budget.
    const limit = this.#pushDeviceLimit;
    const sendNotification: Notify = (options) => notifier(source.module, this.#notifier, { budget: pushBudget(limit) })(options);
    const ctx: LiveSourceContext = {
      publish: (topicId, data, options = {}) =>
        guarded(topicId, () => {
          if (!active()) return;
          const topic = this.#ownTopic(source, topicId);
          const key = options.key;
          const json = liveData(data);
          if (key === undefined) {
            this.#deliver(topic, `{"topic":${JSON.stringify(topic.id)},"data":${json}}`, null);
            return;
          }
          checkKey(key);
          const frame = `{"topic":${JSON.stringify(topic.id)},"key":${JSON.stringify(key)},"data":${json}}`;
          let kept = this.#kept.get(topic.index);
          if (!kept) this.#kept.set(topic.index, (kept = new Map()));
          if (!kept.has(key) && kept.size >= LIVE_LIMITS.keysPerTopic) throw new RangeError(`live topic ${topic.id} already keeps ${LIVE_LIMITS.keysPerTopic} values`);
          kept.set(key, frame);
          this.#deliver(topic, frame, null);
        }),
      forget: (topicId, key) =>
        guarded(topicId, () => {
          if (!active()) return;
          const topic = this.#ownTopic(source, topicId);
          checkKey(key);
          if (!this.#kept.get(topic.index)?.delete(key)) return;
          this.#deliver(topic, JSON.stringify({ topic: topic.id, forget: key }), null);
        }),
      kept: (topicId) => {
        let keys: string[] = [];
        guarded(topicId, () => {
          keys = [...(this.#kept.get(this.#ownTopic(source, topicId).index)?.keys() ?? [])];
        });
        return keys;
      },
      signal: run.controller.signal,
      secrets: source.secrets,
      db: this.#db,
      notify: (options) => {
        try {
          return sendNotification(options);
        } catch (err) {
          console.error(`housekey: module ${source.module.id}: notification dropped:`, source.redact(err));
          return Promise.resolve({ sent: 0, dropped: 0 });
        }
      },
    };
    let running: Promise<void>;
    try {
      running = Promise.resolve(source.module.live!.source!(ctx));
    } catch (err) {
      running = Promise.reject(err);
    }
    running.then(
      () => this.#ended(source, run, undefined),
      (err: unknown) => this.#ended(source, run, err ?? new Error('the source failed')),
    );
  }

  #ownTopic(source: Source, id: string): Topic {
    const topic = this.#byId.get(id);
    if (!topic || topic.source !== source) throw new TypeError(`module ${source.module.id} declares no live topic "${String(id)}"`);
    return topic;
  }

  #ended(source: Source, run: Run, err: unknown): void {
    if (source.run !== run) return;
    source.run = null;
    if (run.controller.signal.aborted) return;
    if (err !== undefined) console.error(`housekey: module ${source.module.id}: live source failed`, source.redact(err));
    if (this.#closed || !this.#wanted(source)) {
      this.#stop(source);
      return;
    }
    if (this.#clock() - run.startedAt >= LIVE_LIMITS.lingerMs) source.failures = 0;
    const delayOf = (failures: number) => Math.min(LIVE_LIMITS.maxRestartDelayMs, 1000 * 2 ** failures);
    const delay = delayOf(source.failures);
    // A source that returns quietly would otherwise restart unnoticed; logged the first time and once the wait is longest.
    if (err === undefined && (source.failures === 0 || (delay === LIVE_LIMITS.maxRestartDelayMs && delayOf(source.failures - 1) < delay))) {
      console.error(`housekey: module ${source.module.id}: live source ended while still wanted; starting it again in ${delay / 1000} s`);
    }
    source.failures++;
    source.restartTimer = this.#timers.set(() => {
      source.restartTimer = null;
      if (!this.#closed && this.#wanted(source)) this.#start(source);
    }, delay);
  }

  #stop(source: Source): void {
    for (const timer of [source.lingerTimer, source.restartTimer]) if (timer !== null) this.#timers.clear(timer);
    source.lingerTimer = null;
    source.restartTimer = null;
    source.failures = 0;
    const run = source.run;
    source.run = null;
    run?.controller.abort();
    for (const topic of source.topics) this.#kept.delete(topic.index);
  }
}

function checkKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || key === '' || key.length > LIVE_LIMITS.keyLength) throw new TypeError(`a live key must be a string of 1 to ${LIVE_LIMITS.keyLength} characters`);
}

export interface CreateLiveHubOptions {
  modules: readonly HousekeyModule[];
  db: HkDb;
  /** Reads the module secrets, as `HousekeyConfig.secrets`. */
  secrets?: SecretSource;
  clock?: () => number;
  timers?: LiveTimers;
  checkSessions?: (ids: string[]) => Promise<Set<string>>;
  resetMarginMs?: number;
  /** The app registry, for the app icon in notifications from sources. */
  apps?: readonly HousekeyAppEntry[];
  /** Devices one `notify` call of a source may send to; unlimited when absent. */
  pushDeviceLimit?: number;
}
