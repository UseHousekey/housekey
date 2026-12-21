import { eq, inArray, sql } from 'drizzle-orm';
import { appFileUrl, type AppRegistry } from './apps.js';
import { base64url } from './crypto.js';
import type { HkBatchItems, HkDb } from './db.js';
import type { HousekeyModule } from './modules.js';
import { base64urlDecode, encryptPayload, PUSH_LIMITS, pushTopic, vapidAuthorization, vapidToken, type PushTransport } from './push.js';
import { hkMeta, hkPersonPermission, hkPersonRole, hkPushSubscription, hkRole } from './schema.js';
import { metaKeyPair } from './services/meta-key.js';
import { effectivePermissions, parsePermissionList } from './services/permissions.js';
import type { ServiceContext } from './services/context.js';
import { claimRate, RATE_WINDOW_MS } from './services/rate.js';

/** The `hk_meta` row that holds the instance's VAPID key pair (P-256). */
export const VAPID_KEY_META = 'vapid_key';
/** The `hk_meta` row that holds the address people open the instance at: the VAPID subject. */
export const INSTANCE_ORIGIN_META = 'instance_origin';

/** What `c.notify` sends. */
export interface NotifyOptions {
  /** At most 120 characters. */
  title: string;
  /** At most 1,000 characters. */
  body?: string;
  /** A path on the instance (`/apps/…`, `/?x=1`), opened when the notification is tapped; `/` by default. */
  url?: string;
  /** A newer notification with the same tag replaces the older one on the device. At most 64 characters. */
  tag?: string;
  /**
   * Who gets it: people holding any of `permissions` (declared by this module), and/or the person
   * ids in `people`. With both, only people who match both. At least one of the two.
   */
  to: { permissions?: readonly string[]; people?: readonly string[] };
  /** `'high'` asks push services to deliver at once, even to a phone saving battery. `'normal'` by default. */
  urgency?: 'normal' | 'high';
  /** Seconds a push service keeps the message for a device that is offline; one day by default. */
  ttl?: number;
}

/** How many devices a notification went to (`sent`: accepted by their push service), and how many it did not reach. */
export interface NotifyResult {
  sent: number;
  dropped: number;
}

export type Notify = (options: NotifyOptions) => Promise<NotifyResult>;

/** What the service worker gets, as JSON. */
export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
  /** The recipient's app icon, a path on the instance. */
  icon?: string;
}

export interface CheckedNotification {
  title: string;
  body: string;
  url: string;
  tag?: string;
  urgency: 'normal' | 'high';
  ttl: number;
  permissions?: string[];
  people?: string[];
}

/** One device a notification was meant for, as the framework's tests see it. */
export interface NotifyDelivery {
  personId: string;
  sessionId: string;
  endpoint: string;
  payload: PushPayload;
  /** The push service's HTTP status, or why it was not sent. */
  outcome: number | 'capped' | 'over_limit' | 'refused' | 'error';
}

export interface NotifyRecord {
  module: string;
  notification: CheckedNotification;
  deliveries: NotifyDelivery[];
  result: NotifyResult;
}

/** The test stand-in for push services may also watch each call. */
export interface ObservingPushTransport extends PushTransport {
  observe?(record: NotifyRecord): void;
}

const NOTHING: NotifyResult = Object.freeze({ sent: 0, dropped: 0 });

function isSamePath(url: string): boolean {
  if (url.length > PUSH_LIMITS.urlLength || !url.startsWith('/') || url.startsWith('//')) return false;
  // Browsers read a backslash as a slash, and control characters are dropped from URLs.
  if (/[\\\u0000-\u0020\u007f]/.test(url)) return false;
  try {
    return new URL(url, 'https://instance.invalid').origin === 'https://instance.invalid';
  } catch {
    return false;
  }
}

function stringList(value: unknown, what: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) throw new TypeError(`notify: to.${what} must be a list of strings`);
  return [...new Set(value as string[])];
}

/** Checks the options of `notify`; a mistake is a `TypeError`, thrown before anything is sent. */
export function checkNotification(module: Pick<HousekeyModule, 'id' | 'permissions'>, options: NotifyOptions): CheckedNotification {
  if (typeof options !== 'object' || options === null) throw new TypeError('notify: give { title, body, to }');
  const { title, body = '', url = '/', tag, urgency = 'normal', ttl = PUSH_LIMITS.defaultTtl, to } = options;
  if (typeof title !== 'string' || title.trim() === '') throw new TypeError('notify: title must be a non-empty string');
  if (title.length > PUSH_LIMITS.titleLength) throw new TypeError(`notify: title is longer than ${PUSH_LIMITS.titleLength} characters`);
  if (typeof body !== 'string') throw new TypeError('notify: body must be a string');
  if (body.length > PUSH_LIMITS.bodyLength) throw new TypeError(`notify: body is longer than ${PUSH_LIMITS.bodyLength} characters`);
  if (typeof url !== 'string' || !isSamePath(url)) throw new TypeError(`notify: url must be a path on this instance, such as "/" (at most ${PUSH_LIMITS.urlLength} characters)`);
  if (tag !== undefined && (typeof tag !== 'string' || tag === '' || tag.length > PUSH_LIMITS.tagLength)) {
    throw new TypeError(`notify: tag must be a string of 1 to ${PUSH_LIMITS.tagLength} characters`);
  }
  if (urgency !== 'normal' && urgency !== 'high') throw new TypeError('notify: urgency must be "normal" or "high"');
  if (!Number.isInteger(ttl) || ttl < 0 || ttl > PUSH_LIMITS.maxTtl) throw new TypeError(`notify: ttl must be a whole number of seconds from 0 to ${PUSH_LIMITS.maxTtl}`);
  if (typeof to !== 'object' || to === null) throw new TypeError('notify: to must be { permissions } and/or { people }');
  const permissions = stringList(to.permissions, 'permissions');
  const people = stringList(to.people, 'people');
  if (permissions === undefined && people === undefined) throw new TypeError('notify: to needs permissions, people or both');
  const declared = new Set(module.permissions.map((p) => p.id));
  for (const permission of permissions ?? []) {
    if (!declared.has(permission)) throw new TypeError(`notify: permission "${permission}" is not declared by module "${module.id}"`);
  }
  const checked: CheckedNotification = { title, body, url, urgency, ttl };
  if (tag !== undefined) checked.tag = tag;
  if (permissions) checked.permissions = permissions;
  if (people) checked.people = people;
  const size = payloadBytes(payloadFor(checked, null));
  if (size > PUSH_LIMITS.payloadBytes) throw new TypeError(`notify: the notification is too large to send (${size} bytes as JSON, at most ${PUSH_LIMITS.payloadBytes})`);
  return checked;
}

function payloadBytes(payload: PushPayload): number {
  return new TextEncoder().encode(JSON.stringify(payload)).byteLength;
}

function payloadFor(n: CheckedNotification, icon: string | null): PushPayload {
  const payload: PushPayload = { title: n.title, body: n.body, url: n.url };
  if (n.tag !== undefined) payload.tag = n.tag;
  if (icon) payload.icon = icon;
  return payload;
}

interface Recipient {
  sessionId: string;
  personId: string;
  appId: string | null;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface NotifierOptions {
  svc: ServiceContext;
  registry: AppRegistry;
  transport: PushTransport;
}

/**
 * How many more devices the current invocation may send to. Shared by every `notify` of one request
 * or one tick, because Cloudflare counts outgoing requests per invocation, not per call.
 */
export interface PushBudget {
  remaining: number;
}

/** A fresh budget for one invocation, or none (unlimited) when the platform sets no limit. */
export function pushBudget(limit: number | undefined): PushBudget | undefined {
  return limit === undefined ? undefined : { remaining: limit };
}

export interface SendOptions {
  /** The invocation's device budget (Cloudflare); unlimited when absent. */
  budget?: PushBudget;
}

const CONCURRENCY = 10;
const SEND_TIMEOUT_MS = 10_000;

/**
 * Sends notifications: finds the recipients' devices (active people, active sessions, a
 * subscription), applies the hourly cap per person and module, encrypts per device and posts to each
 * push service with a VAPID token. Best effort: 2xx counts as sent, 404 and 410 delete the
 * subscription, anything else is logged and counted on the subscription; nothing is retried.
 * Delivery takes two steps, `prepare` and `deliver`, so the sending part can move elsewhere (such
 * as a Durable Object) without the rest.
 */
export class Notifier {
  readonly #svc: ServiceContext;
  readonly #db: HkDb;
  readonly #clock: () => number;
  readonly #registry: AppRegistry;
  readonly #transport: ObservingPushTransport;
  readonly #key: ReturnType<typeof metaKeyPair>;
  readonly #tokens = new Map<string, { token: string; until: number }>();
  readonly #cappedLogged = new Map<string, number>();
  #insecureSubjectLogged = false;
  readonly #iconDropLogged = new Set<string>();

  constructor(options: NotifierOptions) {
    this.#svc = options.svc;
    this.#db = options.svc.db;
    this.#clock = options.svc.clock;
    this.#registry = options.registry;
    this.#transport = options.transport;
    this.#key = metaKeyPair(options.svc, VAPID_KEY_META);
  }

  /** The instance's public VAPID key: the uncompressed point, base64url. Creates the key pair on first use. */
  async publicKey(): Promise<string> {
    const { stored } = await this.#key();
    return publicPoint(stored.jwk);
  }

  /** Sends to every device of the recipients; never throws once the options are checked. */
  async send(module: HousekeyModule, notification: CheckedNotification, options: SendOptions = {}): Promise<NotifyResult> {
    try {
      const { deliveries, dropped } = await this.prepare(module, notification, options);
      const result = await this.deliver(deliveries);
      const total = { sent: result.sent, dropped: dropped.length + result.dropped };
      this.#transport.observe?.({ module: module.id, notification, deliveries: [...dropped, ...result.deliveries], result: total });
      return total;
    } catch (err) {
      console.error(`housekey: module ${module.id}: sending a notification failed`, err);
      return { ...NOTHING };
    }
  }

  /** Works out who gets a notification, takes the hourly cap, and builds each device's payload. */
  async prepare(module: HousekeyModule, n: CheckedNotification, options: SendOptions = {}): Promise<{ deliveries: PreparedDelivery[]; dropped: NotifyDelivery[] }> {
    const recipients = await this.#recipients(n);
    const byPerson = new Map<string, Recipient[]>();
    for (const r of recipients) byPerson.set(r.personId, [...(byPerson.get(r.personId) ?? []), r]);
    const dropped: NotifyDelivery[] = [];
    const deliveries: PreparedDelivery[] = [];
    const claims = await Promise.all([...byPerson.keys()].map(async (personId) => [personId, await this.#claim(module.id, personId)] as const));
    for (const [personId, allowed] of claims) {
      for (const r of byPerson.get(personId)!) {
        const payload = this.#payload(module.id, n, r.appId);
        if (!allowed) dropped.push({ personId, sessionId: r.sessionId, endpoint: r.endpoint, payload, outcome: 'capped' });
        else deliveries.push({ ...r, module: module.id, payload, ttl: n.ttl, urgency: n.urgency, ...(n.tag !== undefined ? { tag: n.tag } : {}) });
      }
    }
    const budget = options.budget;
    if (budget !== undefined) {
      if (deliveries.length > budget.remaining) {
        const over = deliveries.splice(budget.remaining);
        console.warn(
          `housekey: module ${module.id}: a notification was for ${deliveries.length + over.length} devices, but this request or tick may send to only ${budget.remaining} more (at most ${PUSH_LIMITS.cloudflareDevices} in all here); ${over.length} were dropped`,
        );
        for (const d of over) dropped.push({ personId: d.personId, sessionId: d.sessionId, endpoint: d.endpoint, payload: d.payload, outcome: 'over_limit' });
      }
      budget.remaining -= deliveries.length;
    }
    return { deliveries, dropped };
  }

  /** Encrypts and posts each prepared delivery, then records what happened in one batch. */
  async deliver(deliveries: readonly PreparedDelivery[]): Promise<NotifyResult & { deliveries: NotifyDelivery[] }> {
    if (deliveries.length === 0) return { sent: 0, dropped: 0, deliveries: [] };
    const [{ privateKey, stored }, origin] = await Promise.all([this.#key(), this.#origin()]);
    if (!origin) {
      console.error('housekey: no notification was sent: the instance address is not known yet (it is stored when a device turns notifications on)');
      return { sent: 0, dropped: deliveries.length, deliveries: deliveries.map((d) => outcomeOf(d, 'error')) };
    }
    if (!origin.startsWith('https:') && !this.#insecureSubjectLogged) {
      this.#insecureSubjectLogged = true;
      console.warn(`housekey: notifications are signed with the instance address ${origin}, which is not https:; Chrome's push service accepts that, others may refuse it (logged once)`);
    }
    const publicKey = publicPoint(stored.jwk);
    const outcomes: NotifyDelivery[] = [];
    for (let i = 0; i < deliveries.length; i += CONCURRENCY) {
      const chunk = deliveries.slice(i, i + CONCURRENCY);
      outcomes.push(...(await Promise.all(chunk.map((d) => this.#post(d, privateKey, publicKey, origin)))));
    }
    const now = this.#clock();
    const delivered = outcomes.filter((o) => typeof o.outcome === 'number' && o.outcome >= 200 && o.outcome < 300);
    const gone = outcomes.filter((o) => o.outcome === 404 || o.outcome === 410);
    const failed = outcomes.filter((o) => !delivered.includes(o) && !gone.includes(o) && o.outcome !== 'refused');
    const { orm } = this.#db;
    const statements: HkBatchItems[number][] = [];
    if (delivered.length > 0) statements.push(orm.update(hkPushSubscription).set({ lastDeliveredAt: now }).where(inArray(hkPushSubscription.endpoint, delivered.map((o) => o.endpoint))));
    if (gone.length > 0) statements.push(orm.delete(hkPushSubscription).where(inArray(hkPushSubscription.endpoint, gone.map((o) => o.endpoint))));
    if (failed.length > 0) {
      statements.push(
        orm
          .update(hkPushSubscription)
          .set({ failureCount: sql`${hkPushSubscription.failureCount} + 1` })
          .where(inArray(hkPushSubscription.endpoint, failed.map((o) => o.endpoint))),
      );
    }
    if (statements.length > 0) {
      try {
        await this.#db.batch(statements as HkBatchItems);
      } catch (err) {
        console.error('housekey: could not record notification deliveries', err);
      }
    }
    return { sent: delivered.length, dropped: outcomes.length - delivered.length, deliveries: outcomes };
  }

  async #post(d: PreparedDelivery, privateKey: CryptoKey, publicKey: string, origin: string): Promise<NotifyDelivery> {
    let url: URL;
    try {
      url = new URL(d.endpoint);
    } catch {
      return outcomeOf(d, 'refused');
    }
    if (!this.#transport.allowed(url)) {
      console.error(`housekey: module ${d.module}: a stored push subscription points at ${url.host}, which is not a known push service; it is skipped`);
      return outcomeOf(d, 'refused');
    }
    try {
      const body = await encryptPayload(new TextEncoder().encode(JSON.stringify(d.payload)), d);
      const headers: Record<string, string> = {
        Authorization: vapidAuthorization(await this.#token(url.origin, privateKey, origin), publicKey),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(d.ttl),
        Urgency: d.urgency,
      };
      if (d.tag !== undefined) headers.Topic = await pushTopic(d.tag);
      // Never follow a redirect: the allowlist is checked on this address only.
      const response = await this.#transport.fetch(new Request(url.href, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(SEND_TIMEOUT_MS) }));
      await response.body?.cancel().catch(() => {});
      const ok = response.status >= 200 && response.status < 300;
      if (!ok && response.status !== 404 && response.status !== 410) console.warn(`housekey: module ${d.module}: the push service ${url.host} answered ${response.status}; the notification to one device was dropped`);
      return outcomeOf(d, response.status);
    } catch (err) {
      console.warn(`housekey: module ${d.module}: sending to the push service ${url.host} failed; the notification to one device was dropped`, err instanceof Error ? err.message : err);
      return outcomeOf(d, 'error');
    }
  }

  async #token(audience: string, privateKey: CryptoKey, subject: string): Promise<string> {
    const now = this.#clock();
    const cacheKey = `${audience} ${subject}`;
    const cached = this.#tokens.get(cacheKey);
    if (cached && cached.until > now) return cached.token;
    const token = await vapidToken(privateKey, audience, subject, now);
    this.#tokens.set(cacheKey, { token, until: now + PUSH_LIMITS.vapidCacheMs });
    return token;
  }

  async #origin(): Promise<string | null> {
    const row = await this.#db.orm.select({ value: hkMeta.value }).from(hkMeta).where(eq(hkMeta.key, INSTANCE_ORIGIN_META)).get();
    return row?.value ?? null;
  }

  /** The payload with the app's icon, or without it when the icon's path would make it too large. */
  #payload(moduleId: string, n: CheckedNotification, appId: string | null): PushPayload {
    const icon = this.#icon(appId);
    const payload = payloadFor(n, icon);
    if (icon === null || payloadBytes(payload) <= PUSH_LIMITS.payloadBytes) return payload;
    if (!this.#iconDropLogged.has(moduleId)) {
      this.#iconDropLogged.add(moduleId);
      console.warn(`housekey: module ${moduleId}: a notification is sent without the app icon, which would make it too large (logged once)`);
    }
    return payloadFor(n, null);
  }

  #icon(appId: string | null): string | null {
    const entry = this.#registry.resolve(appId);
    return entry ? appFileUrl(entry.id, entry.icon.src) : null;
  }

  async #claim(moduleId: string, personId: string): Promise<boolean> {
    const key = `notify:${moduleId}:${personId}`;
    const claim = await claimRate(this.#svc, key, PUSH_LIMITS.perPersonPerHour, RATE_WINDOW_MS);
    if (claim.ok) return true;
    const windowEnds = this.#clock() + claim.retryAfter * 1000;
    const logged = this.#cappedLogged.get(key);
    if (logged === undefined || logged <= this.#clock()) {
      this.#cappedLogged.set(key, windowEnds);
      console.warn(
        `housekey: module ${moduleId}: person ${personId} reached ${PUSH_LIMITS.perPersonPerHour} notifications this hour, so further ones to them are dropped until ${new Date(windowEnds).toISOString()} (logged once per hour)`,
      );
    }
    return false;
  }

  async #recipients(n: CheckedNotification): Promise<Recipient[]> {
    const now = this.#clock();
    const people = n.people;
    if (people?.length === 0 || n.permissions?.length === 0) return [];
    const rows = await this.#db.orm.all<{ session_id: string; person_id: string; app_id: string | null; endpoint: string; p256dh: string; auth: string }>(sql`
      SELECT s.session_id, s.person_id, p.app_id, s.endpoint, s.p256dh, s.auth
      FROM ${hkPushSubscription} s
      JOIN hk_session ss ON ss.id = s.session_id AND ss.person_id = s.person_id
      JOIN hk_person p ON p.id = s.person_id
      WHERE ss.revoked_at IS NULL AND ss.expires_at > ${now} AND p.disabled_at IS NULL
      ORDER BY s.created_at DESC`);
    let recipients: Recipient[] = rows
      .filter((r) => !people || people.includes(r.person_id))
      .map((r) => ({ sessionId: r.session_id, personId: r.person_id, appId: r.app_id, endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth }));
    if (n.permissions && recipients.length > 0) {
      const ids = [...new Set(recipients.map((r) => r.personId))];
      const [roleRows, overrides] = await this.#db.batch([
        this.#db.orm
          .select({ personId: hkPersonRole.personId, permissions: hkRole.permissions })
          .from(hkPersonRole)
          .innerJoin(hkRole, eq(hkRole.id, hkPersonRole.roleId))
          .where(inArray(hkPersonRole.personId, ids)),
        this.#db.orm
          .select({ personId: hkPersonPermission.personId, permission: hkPersonPermission.permission, effect: hkPersonPermission.effect })
          .from(hkPersonPermission)
          .where(inArray(hkPersonPermission.personId, ids)),
      ]);
      const wanted = n.permissions;
      const holders = new Set(
        ids.filter((id) => {
          const held = effectivePermissions(
            roleRows.filter((r) => r.personId === id).map((r) => parsePermissionList(r.permissions)),
            overrides.filter((o) => o.personId === id),
          );
          return wanted.some((p) => held.includes(p));
        }),
      );
      recipients = recipients.filter((r) => holders.has(r.personId));
    }
    return recipients;
  }
}

/** One device, ready to be encrypted and posted. */
export interface PreparedDelivery {
  module: string;
  sessionId: string;
  personId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  payload: PushPayload;
  ttl: number;
  urgency: 'normal' | 'high';
  tag?: string;
}

function outcomeOf(d: PreparedDelivery, outcome: NotifyDelivery['outcome']): NotifyDelivery {
  return { personId: d.personId, sessionId: d.sessionId, endpoint: d.endpoint, payload: d.payload, outcome };
}

function publicPoint(jwk: { x: string; y: string }): string {
  const point = new Uint8Array(65);
  point[0] = 4;
  point.set(base64urlDecode(jwk.x)!, 1);
  point.set(base64urlDecode(jwk.y)!, 33);
  return base64url(point);
}

/**
 * The `notify` of a context: checks the options at once (a `TypeError` for a mistake), then sends,
 * unless `skip` (view-as) makes it a no-op. `schedule` hands the sending to `waitUntil` in routes.
 */
export function notifier(
  module: HousekeyModule,
  sender: Notifier | undefined,
  options: { skip?: boolean; budget?: PushBudget | undefined; schedule?: (promise: Promise<unknown>) => void } = {},
): Notify {
  return (notification) => {
    const checked = checkNotification(module, notification);
    if (options.skip || !sender) return Promise.resolve({ ...NOTHING });
    const sending = sender.send(module, checked, options.budget === undefined ? {} : { budget: options.budget });
    options.schedule?.(sending);
    return sending;
  };
}
