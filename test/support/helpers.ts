import {
  createHousekey,
  defaultRandom,
  hkSetup,
  invites,
  migrate,
  people,
  SESSION_COOKIE,
  type HkDb,
  type HousekeyAppEntry,
  type HousekeyApp,
  type HousekeyModule,
  type ServiceContext,
  type ServiceFetcher,
} from '@housekey/core/internal';
import { emptyDb } from '@housekey/test-db';

/** Database access for tests: D1 in the Workers runtime, node:sqlite on Node (chosen by the Vitest project). */
export { emptyDb, execute, queryRows } from '@housekey/test-db';

export const ORIGIN = 'https://hk.test';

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

export interface TestCore {
  app: HousekeyApp;
  svc: ServiceContext;
  clock: TestClock;
  /** Sends a request; the client IP is `203.0.113.7` unless `platform.clientIp` says otherwise (`null`: unknown). */
  request(path: string, init?: RequestInit, platform?: { clientIp?: string | null }): Promise<Response>;
}

/** A migrated, set-up database plus a core instance with a controllable clock. */
export interface MakeCoreOptions {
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
    svc,
    clock,
    request: async (path, init, platform) =>
      app.fetch(new Request(ORIGIN + path, init), {
        platform: { clientIp: platform?.clientIp === undefined ? '203.0.113.7' : platform.clientIp, waitUntil: () => {} },
      }),
  };
}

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

/** Creates a person with an invite and joins, returning the session token. */
export async function joinAs(core: TestCore, name: string): Promise<{ personId: string; token: string }> {
  const person = await people.createPerson(core.svc, { name });
  const invite = await invites.createInvite(core.svc, person.id);
  const res = await postJoin(core, invite.token);
  if (res.status !== 303) throw new Error(`join failed with ${res.status}`);
  return { personId: person.id, token: sessionTokenFrom(res) };
}
