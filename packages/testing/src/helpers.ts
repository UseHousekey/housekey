import {
  createHousekey,
  defaultRandom,
  hkSetup,
  invites,
  migrate,
  people,
  roles,
  SESSION_COOKIE,
  type HkDb,
  type HousekeyAppEntry,
  type HousekeyApp,
  type HousekeyModule,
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
  advance(ms: number): void;
}

export function makeClock(start = Date.UTC(2026, 0, 1)): TestClock {
  const clock = (() => clock.now) as TestClock;
  clock.now = start;
  clock.advance = (ms) => {
    clock.now += ms;
  };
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
      secrets: (id) => (options.secrets && Object.hasOwn(options.secrets, id) ? options.secrets[id] : undefined),
      ...(options.services ? { services: (name: string) => (Object.hasOwn(options.services!, name) ? options.services![name] : undefined) } : {}),
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
    apps: options.apps ?? [],
    modules: options.modules ?? [],
  });
  return {
    app,
    db,
    svc,
    clock,
    request: async (path, init, platform) =>
      app.fetch(new Request(ORIGIN + path, init), {
        platform: { clientIp: platform?.clientIp === undefined ? '203.0.113.7' : platform.clientIp, waitUntil: () => {} },
      }),
  };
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
