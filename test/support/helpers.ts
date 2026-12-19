import { env } from 'cloudflare:workers';
import { d1Db } from '@housekey/cloudflare';
import {
  createHousekey,
  defaultRandom,
  hkSetup,
  invites,
  migrate,
  people,
  SESSION_COOKIE,
  type HkDb,
  type HousekeyApp,
  type ServiceContext,
} from '@housekey/core';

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

/** Drops every framework table so a test starts from an empty database. */
export async function emptyDb(): Promise<HkDb> {
  const { results } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'hk\\_%' ESCAPE '\\' OR name LIKE 'test\\_%' ESCAPE '\\')",
  ).all<{ name: string }>();
  if (results.length > 0) {
    await env.DB.batch([
      env.DB.prepare('PRAGMA defer_foreign_keys = on'),
      ...results.map((r) => env.DB.prepare(`DROP TABLE "${r.name}"`)),
    ]);
  }
  return d1Db(env.DB);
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
  request(path: string, init?: RequestInit): Promise<Response>;
}

/** A migrated, set-up database plus a core instance with a controllable clock. */
export async function makeCore(options: { setupComplete?: boolean; locale?: string } = {}): Promise<TestCore> {
  const db = await migratedDb();
  const clock = makeClock();
  const svc = serviceContext(db, clock);
  if (options.setupComplete !== false) await completeSetup(svc);
  const app = createHousekey({
    db,
    clock,
    assets: { fetch: async () => new Response('asset-fallback', { status: 404 }) },
    config: { locale: options.locale ?? 'en' },
  });
  return {
    app,
    svc,
    clock,
    request: async (path, init) =>
      app.fetch(new Request(ORIGIN + path, init), {
        platform: { clientIp: '203.0.113.7', waitUntil: () => {} },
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
