import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  canonicalTimeZone,
  defineModule,
  hkJob,
  hkMeta,
  isJobDue,
  JOB_LIMITS,
  localTime,
  ModuleError,
  runScheduled,
  TIME_ZONE_META,
  validateModules,
  type HousekeyModule,
  type JobContext,
  type ModuleJob,
} from '@housekey/core/internal';
import { adminApi, makeAdmin } from '../../testing/src/admin';
import { joinAs, makeCore, type TestCore } from '../../testing/src/helpers';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SECRET = 'chores-token-4b6a2d8e0f1c3e5a';

let errors: MockInstance<typeof console.error>;
let warnings: MockInstance<typeof console.warn>;

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function logged(spy: MockInstance<(...args: unknown[]) => void>): string {
  return spy.mock.calls.map((args) => args.map((a) => (a instanceof Error ? `${a.stack}` : String(a))).join(' ')).join('\n');
}

function chores(jobs: ModuleJob[], extra: Partial<HousekeyModule> = {}): HousekeyModule {
  return {
    id: 'chores',
    permissions: [{ id: 'chores.see', description: 'See chores' }],
    migrations: [],
    secrets: [{ id: 'CHORES_TOKEN', description: 'Token' }],
    live: { topics: [{ id: 'chores.due', permission: 'chores.see' }] },
    routes() {},
    jobs,
    ...extra,
  };
}

function counter(id: string, schedule: { every: number } | { at: string }, seen: JobContext[] = []): ModuleJob & { seen: JobContext[] } {
  return {
    id,
    ...schedule,
    seen,
    run: async (ctx) => {
      seen.push(ctx);
    },
  };
}

async function jobRows(core: TestCore) {
  return core.db.orm.select().from(hkJob);
}

/** Milliseconds since the epoch of a UTC wall-clock time. */
const utc = (iso: string) => Date.parse(`${iso}Z`);

describe('job declarations', () => {
  it('refuses bad ids, duplicates, both or neither schedule, out-of-range values and a missing run', () => {
    const run = async () => {};
    const bad = chores([
      { id: 'Refresh', every: 5, run },
      { id: 'ok', every: 5, run },
      { id: 'ok', every: 5, run },
      { id: 'both', every: 5, at: '10:00', run },
      { id: 'neither', run } as ModuleJob,
      { id: 'zero', every: 0, run },
      { id: 'long', every: 1441, run },
      { id: 'half', every: 1.5, run },
      { id: 'late', at: '24:00', run },
      { id: 'short', at: '7:30', run },
      { id: 'norun', every: 5 } as unknown as ModuleJob,
    ]);
    let error: unknown;
    try {
      validateModules([bad]);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ModuleError);
    expect((error as ModuleError).problems).toEqual([
      'module "chores": job "Refresh": the id must match ^[a-z0-9][a-z0-9_-]{0,63}$',
      'module "chores": job "ok" is declared twice',
      'module "chores": job "both": give exactly one of every (minutes) or at ("HH:MM")',
      'module "chores": job "neither": give exactly one of every (minutes) or at ("HH:MM")',
      'module "chores": job "zero": every must be a whole number of minutes from 1 to 1440',
      'module "chores": job "long": every must be a whole number of minutes from 1 to 1440',
      'module "chores": job "half": every must be a whole number of minutes from 1 to 1440',
      'module "chores": job "late": at must be a time "HH:MM" from 00:00 to 23:59',
      'module "chores": job "short": at must be a time "HH:MM" from 00:00 to 23:59',
      'module "chores": job "norun": run must be a function',
    ]);
    expect(() => validateModules([chores('nope' as never)])).toThrow(/jobs must be a list/);
  });
});

describe('when a job is due', () => {
  it('runs an every job on its first tick, then whole minutes after the minute its last run started', () => {
    const job = { every: 10 };
    expect(isJobDue(job, null, utc('2026-05-01T12:00:03'), 'UTC')).toBe(true);
    const last = utc('2026-05-01T12:00:00');
    expect(isJobDue(job, last, utc('2026-05-01T12:09:59'), 'UTC')).toBe(false);
    // A tick that fires a little late or early within the minute doesn't push the schedule back.
    expect(isJobDue(job, last, utc('2026-05-01T12:10:00.400'), 'UTC')).toBe(true);
    expect(isJobDue(job, last, utc('2026-05-01T17:42:00'), 'UTC')).toBe(true);
  });

  it('runs an at job from its time on a day it has not run, in the instance time zone', () => {
    const job = { at: '19:00' };
    const zone = 'Europe/Amsterdam';
    // 19:00 in Amsterdam is 17:00 UTC in summer.
    expect(isJobDue(job, null, utc('2026-06-10T16:59:00'), zone)).toBe(false);
    expect(isJobDue(job, null, utc('2026-06-10T17:00:00'), zone)).toBe(true);
    const ran = utc('2026-06-10T17:00:00');
    expect(isJobDue(job, ran, utc('2026-06-10T17:01:00'), zone)).toBe(false);
    expect(isJobDue(job, ran, utc('2026-06-10T21:59:00'), zone)).toBe(false);
    expect(isJobDue(job, ran, utc('2026-06-11T16:59:00'), zone)).toBe(false);
    expect(isJobDue(job, ran, utc('2026-06-11T17:00:00'), zone)).toBe(true);
    // Not by UTC: at 19:00 UTC it is 21:00 in Amsterdam, a day the job already ran.
    expect(isJobDue(job, ran, utc('2026-06-10T19:00:00'), zone)).toBe(false);
  });

  it('runs an at job once after a gap, at the first tick past its time, and never makes up missed days', () => {
    const job = { at: '19:00' };
    const ranThreeDaysAgo = utc('2026-06-07T19:00:00');
    expect(isJobDue(job, ranThreeDaysAgo, utc('2026-06-10T23:30:00'), 'UTC')).toBe(true);
    // Down from before 19:00 until the next morning: yesterday's run is simply missed.
    const ranTwoDaysAgo = utc('2026-06-08T19:00:00');
    expect(isJobDue(job, ranTwoDaysAgo, utc('2026-06-10T08:00:00'), 'UTC')).toBe(false);
    expect(isJobDue(job, ranTwoDaysAgo, utc('2026-06-10T19:00:00'), 'UTC')).toBe(true);
  });

  it('runs at the first tick after a skipped time on the spring change day, and once on the autumn change day', () => {
    const zone = 'Europe/Amsterdam';
    const job = { at: '02:30' };
    // 29 March 2026: clocks go from 02:00 to 03:00, so 02:30 does not exist.
    expect(localTime(utc('2026-03-29T00:59:00'), zone)).toEqual({ date: '2026-03-29', minutes: 1 * 60 + 59 });
    expect(localTime(utc('2026-03-29T01:00:00'), zone)).toEqual({ date: '2026-03-29', minutes: 3 * 60 });
    const yesterday = utc('2026-03-28T01:30:00');
    expect(isJobDue(job, yesterday, utc('2026-03-29T00:59:00'), zone)).toBe(false);
    expect(isJobDue(job, yesterday, utc('2026-03-29T01:00:00'), zone)).toBe(true);
    // 25 October 2026: clocks go from 03:00 back to 02:00, so 02:30 happens twice.
    const firstHalfPast = utc('2026-10-25T00:30:00');
    const secondHalfPast = utc('2026-10-25T01:30:00');
    expect(localTime(firstHalfPast, zone)).toEqual(localTime(secondHalfPast, zone));
    expect(isJobDue(job, utc('2026-10-24T00:30:00'), firstHalfPast, zone)).toBe(true);
    expect(isJobDue(job, firstHalfPast, secondHalfPast, zone)).toBe(false);
    // Hour-long days don't shift an every job.
    expect(isJobDue({ every: 60 }, utc('2026-10-25T00:00:00'), utc('2026-10-25T01:00:00'), zone)).toBe(true);
  });
});

describe('the tick', () => {
  it('runs due jobs, records them, and has no backlog after a gap', async () => {
    const often = counter('often', { every: 10 });
    const core = await makeCore({ modules: [chores([often])], secrets: { CHORES_TOKEN: SECRET } });
    expect(await core.jobs.tick()).toEqual(['chores/often']);
    expect(often.seen[0]).toMatchObject({ now: core.clock.now, timeZone: 'UTC', secrets: { CHORES_TOKEN: SECRET } });
    expect(await jobRows(core)).toEqual([{ module: 'chores', job: 'often', lastRun: core.clock.now, runningUntil: null }]);
    core.clock.advance(MINUTE);
    expect(await core.jobs.tick()).toEqual([]);
    core.clock.advance(9 * MINUTE);
    expect(await core.jobs.tick()).toEqual(['chores/often']);
    core.clock.advance(5 * HOUR);
    expect(await core.jobs.tick()).toEqual(['chores/often']);
    expect(await core.jobs.tick()).toEqual([]);
    expect(often.seen).toHaveLength(3);
  });

  it('registers no routes in a core that has only ticked, and routes without the expression-compiling router', async () => {
    const core = await makeCore({ modules: [chores([counter('often', { every: 10 })])], secrets: { CHORES_TOKEN: SECRET } });
    expect(await core.jobs.tick()).toEqual(['chores/often']);
    expect(core.app.routes).toHaveLength(0);
    expect(core.app.router.name).toBe('SmartRouter');
    expect((await core.request('/api/me')).status).toBe(401);
    expect(core.app.routes.length).toBeGreaterThan(0);
    expect(core.app.router.name).not.toMatch(/RegExpRouter/);
  });

  it('runs a job once when two ticks or two processes on one database tick at the same time', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let runs = 0;
    const slow: ModuleJob = {
      id: 'slow',
      every: 1,
      run: async () => {
        runs++;
        await gate;
      },
    };
    const module = chores([slow]);
    const core = await makeCore({ modules: [module], secrets: { CHORES_TOKEN: SECRET } });
    const other = await makeCore({ modules: [module], secrets: { CHORES_TOKEN: SECRET }, shared: core });
    const ticks = Promise.all([core.jobs.tick(), core.jobs.tick(), other.jobs.tick()]);
    await vi.waitFor(() => expect(runs).toBe(1));
    // Still running at the next minute: not started a second time.
    core.clock.advance(MINUTE);
    expect(await other.jobs.tick()).toEqual([]);
    release();
    expect((await ticks).flat()).toEqual(['chores/slow']);
    expect(runs).toBe(1);
  });

  it('takes over a job whose run never cleared its claim (a crash) once the claim expired', async () => {
    const often = counter('often', { every: 1 });
    const core = await makeCore({ modules: [chores([often])], secrets: { CHORES_TOKEN: SECRET } });
    const now = core.clock.now;
    await core.db.orm.insert(hkJob).values({ module: 'chores', job: 'often', lastRun: now - HOUR, runningUntil: now + 5 * MINUTE });
    expect(await core.jobs.tick()).toEqual([]);
    core.clock.advance(5 * MINUTE);
    expect(await core.jobs.tick()).toEqual(['chores/often']);
    expect((await jobRows(core))[0]!.runningUntil).toBeNull();
    expect(JOB_LIMITS.runMs).toBe(15 * MINUTE);
  });

  it('records a new daily job whose time already passed today as run today, so it first runs tomorrow', async () => {
    const job = counter('morning', { at: '07:00' });
    const core = await makeCore({ modules: [chores([job])], secrets: { CHORES_TOKEN: SECRET } });
    core.clock.now = utc('2026-06-10T23:10:00');
    expect(await core.jobs.tick()).toEqual([]);
    expect(await jobRows(core)).toEqual([{ module: 'chores', job: 'morning', lastRun: utc('2026-06-10T23:10:00'), runningUntil: null }]);
    core.clock.now = utc('2026-06-11T06:59:00');
    expect(await core.jobs.tick()).toEqual([]);
    core.clock.now = utc('2026-06-11T07:00:00');
    expect(await core.jobs.tick()).toEqual(['chores/morning']);
    expect(job.seen).toHaveLength(1);
  });

  it('claims with the last run it read, so a tick that read before another tick ran does not run the job again', async () => {
    const often = counter('often', { every: 1 });
    const module = chores([often]);
    const core = await makeCore({ modules: [module], secrets: { CHORES_TOKEN: SECRET } });
    const other = await makeCore({ modules: [module], secrets: { CHORES_TOKEN: SECRET }, shared: core });
    core.clock.now = utc('2026-06-10T10:00:00');
    expect(await core.jobs.tick()).toEqual(['chores/often']);
    core.clock.advance(MINUTE);
    const stale = await jobRows(core);
    expect(await core.jobs.tick()).toEqual(['chores/often']);
    // The other process read the row before that run started and cleared its claim, then claims.
    const select = core.db.orm.select.bind(core.db.orm);
    vi.spyOn(core.db.orm, 'select').mockImplementation(((...args: unknown[]) =>
      args.length === 0 ? { from: async () => stale } : (select as (...a: unknown[]) => unknown)(...args)) as typeof select);
    expect(await other.jobs.tick()).toEqual([]);
    expect(often.seen).toHaveLength(2);
  });

  it('logs taking over a run that did not finish', async () => {
    const often = counter('often', { every: 1 });
    const core = await makeCore({ modules: [chores([often])], secrets: { CHORES_TOKEN: SECRET } });
    const now = core.clock.now;
    await core.db.orm.insert(hkJob).values({ module: 'chores', job: 'often', lastRun: now - HOUR, runningUntil: now });
    expect(await core.jobs.tick()).toEqual(['chores/often']);
    expect(logged(warnings)).toContain("job often's previous run did not finish (stopped or crashed); running it again");
  });

  it('starts nothing once the server is stopping', async () => {
    const often = counter('often', { every: 1 });
    const core = await makeCore({ modules: [chores([often])], secrets: { CHORES_TOKEN: SECRET } });
    const stop = new AbortController();
    stop.abort();
    expect(await core.jobs.tick({ signal: stop.signal })).toEqual([]);
    expect(await jobRows(core)).toEqual([]);
    expect(often.seen).toEqual([]);
  });

  it('logs a claim it could not clear apart from the run, which still counts as run', async () => {
    const often = counter('often', { every: 1 });
    const core = await makeCore({ modules: [chores([often])], secrets: { CHORES_TOKEN: SECRET } });
    const run = core.db.orm.run.bind(core.db.orm);
    const text = (query: unknown) =>
      ((query as { queryChunks?: unknown[] }).queryChunks ?? []).map((chunk) => String((chunk as { value?: unknown } | null)?.value ?? '')).join('');
    vi.spyOn(core.db.orm, 'run').mockImplementation(((query: Parameters<typeof run>[0]) =>
      text(query).includes('SET running_until = NULL') ? Promise.reject(new Error('database is locked')) : run(query)) as typeof run);
    expect(await core.jobs.tick()).toEqual(['chores/often']);
    expect(logged(errors)).toContain('job often ran, but its claim could not be cleared, so it runs again only after 15 minutes');
    expect(logged(errors)).not.toContain('could not be scheduled');
  });

  it('uses the time the adapter gives for the tick', async () => {
    const often = counter('often', { every: 10 });
    const core = await makeCore({ modules: [chores([often])], secrets: { CHORES_TOKEN: SECRET } });
    core.clock.now = utc('2026-06-10T10:00:00');
    await core.jobs.tick();
    core.clock.now = utc('2026-06-10T10:09:59');
    expect(await runScheduled(core.app, { waitUntil: () => {}, now: utc('2026-06-10T10:10:00') })).toEqual(['chores/often']);
    expect(often.seen[1]!.now).toBe(utc('2026-06-10T10:10:00'));
  });

  it('in a long-lived process, does not start a run again that outlived its claim by ignoring its signal', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let runs = 0;
    const stubborn: ModuleJob = {
      id: 'stubborn',
      every: 1,
      run: async () => {
        runs++;
        await gate;
      },
    };
    const core = await makeCore({ modules: [chores([stubborn])], secrets: { CHORES_TOKEN: SECRET } });
    const first = runScheduled(core.app, { waitUntil: () => {}, longLived: true });
    await vi.waitFor(() => expect(runs).toBe(1));
    core.clock.advance(JOB_LIMITS.runMs);
    expect(await runScheduled(core.app, { waitUntil: () => {}, longLived: true })).toEqual([]);
    expect(await runScheduled(core.app, { waitUntil: () => {}, longLived: true })).toEqual([]);
    expect(logged(warnings).match(/job stubborn is still running after 15 minutes/g)).toHaveLength(1);
    release();
    expect(await first).toEqual(['chores/stubborn']);
    core.clock.advance(MINUTE);
    expect(await runScheduled(core.app, { waitUntil: () => {}, longLived: true })).toEqual(['chores/stubborn']);
  });

  it('logs a failed run with the secrets replaced and waits for the next due time', async () => {
    let calls = 0;
    const failing: ModuleJob = {
      id: 'failing',
      every: 30,
      run: async (ctx) => {
        calls++;
        throw new Error(`the service refused ${ctx.secrets.CHORES_TOKEN}`);
      },
    };
    const core = await makeCore({ modules: [chores([failing])], secrets: { CHORES_TOKEN: SECRET } });
    expect(await core.jobs.tick()).toEqual(['chores/failing']);
    expect(logged(errors)).toContain('housekey: module chores: job failing failed');
    expect(logged(errors)).toContain('the service refused [redacted]');
    expect(logged(errors)).not.toContain(SECRET);
    core.clock.advance(MINUTE);
    await core.jobs.tick();
    expect(calls).toBe(1);
    expect((await jobRows(core))[0]!.runningUntil).toBeNull();
    core.clock.advance(29 * MINUTE);
    await core.jobs.tick();
    expect(calls).toBe(2);
  });

  it('returns at once without a database query when no module has a job', async () => {
    const core = await makeCore({ modules: [chores([])], secrets: { CHORES_TOKEN: SECRET } });
    const orm = core.db.orm;
    const spies = [vi.spyOn(orm, 'select'), vi.spyOn(orm, 'run'), vi.spyOn(orm, 'all'), vi.spyOn(orm, 'get'), vi.spyOn(orm, 'insert'), vi.spyOn(orm, 'update'), vi.spyOn(core.db, 'batch')];
    expect(await core.jobs.tick()).toEqual([]);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('skips the jobs of a module with a required secret not set, says so once, and touches no table for them', async () => {
    const often = counter('often', { every: 1 });
    const core = await makeCore({ modules: [chores([often])] });
    const select = vi.spyOn(core.db.orm, 'select');
    expect(await core.jobs.tick()).toEqual([]);
    expect(select).not.toHaveBeenCalled();
    expect(often.seen).toEqual([]);
    expect(logged(errors).match(/module "chores" is not configured, so its jobs don't run/g)).toHaveLength(1);
  });

  it('runs nothing before setup is finished', async () => {
    const often = counter('often', { every: 1 });
    const core = await makeCore({ modules: [chores([often])], secrets: { CHORES_TOKEN: SECRET }, setupComplete: false });
    expect(await core.jobs.tick()).toEqual([]);
    expect(await jobRows(core)).toEqual([]);
  });

  it('lets a job publish to the people subscribed to its topic', async () => {
    const remind: ModuleJob = {
      id: 'remind',
      every: 5,
      run: async (ctx) => ctx.publish('chores.due', { chore: 'Bins' }),
    };
    const core = await makeCore({ modules: [chores([remind])], secrets: { CHORES_TOKEN: SECRET } });
    const alice = await joinAs(core, 'Alice', { permissions: ['chores.see'] });
    const socket = await core.live.connect(alice);
    socket.subscribe('chores.due');
    await socket.waitFor((frame) => typeof frame === 'object' && 'reset' in frame);
    await core.jobs.tick();
    expect(core.published).toEqual([{ topic: 'chores.due', data: { chore: 'Bins' } }]);
    await socket.waitFor((frame) => typeof frame === 'object' && 'data' in frame);
    core.live.close();
  });

  it('aborts the signal of a running job when the server stops', async () => {
    let seen: AbortSignal | null = null;
    const waits: ModuleJob = {
      id: 'waits',
      every: 1,
      run: (ctx) =>
        new Promise<void>((resolve) => {
          seen = ctx.signal;
          ctx.signal.addEventListener('abort', () => resolve());
        }),
    };
    const core = await makeCore({ modules: [chores([waits])], secrets: { CHORES_TOKEN: SECRET } });
    const stop = new AbortController();
    const tick = core.jobs.tick({ signal: stop.signal });
    await vi.waitFor(() => expect(seen).not.toBeNull());
    expect(seen!.aborted).toBe(false);
    stop.abort();
    expect(await tick).toEqual(['chores/waits']);
    expect(seen!.aborted).toBe(true);
  });

  it('runs one job on demand in tests, with publish captured and its error passed on', async () => {
    const remind: ModuleJob = {
      id: 'remind',
      at: '07:00',
      run: async (ctx) => {
        ctx.publish('chores.due', { at: ctx.now, zone: ctx.timeZone }, { to: ['p1'] });
        if (ctx.secrets.CHORES_TOKEN !== SECRET) throw new Error('no token');
      },
    };
    const core = await makeCore({ modules: [chores([remind])], secrets: { CHORES_TOKEN: SECRET }, timeZone: 'Europe/Amsterdam' });
    await core.jobs.run('chores', 'remind');
    expect(core.published).toEqual([{ topic: 'chores.due', data: { at: core.clock.now, zone: 'Europe/Amsterdam' }, to: ['p1'] }]);
    await expect(core.jobs.run('chores', 'nope')).rejects.toThrow(/has no job "nope"/);
    const unset = await makeCore({ modules: [chores([remind])], secrets: { CHORES_TOKEN: 'other' } });
    await expect(unset.jobs.run('chores', 'remind')).rejects.toThrow('no token');
    const unconfigured = await makeCore({ modules: [chores([remind])] });
    await expect(unconfigured.jobs.run('chores', 'remind')).rejects.toThrow('module "chores" is not configured: secret CHORES_TOKEN not set');
  });

  it('runs the module migrations before a job run on demand, as the tick does, without opening setup', async () => {
    const count: ModuleJob = {
      id: 'count',
      every: 5,
      run: async (ctx) => {
        await ctx.db.orm.run(sql`INSERT INTO chores_chore (id) VALUES ('c1')`);
      },
    };
    const core = await makeCore({
      modules: [chores([count], { migrations: [{ id: '0001_init', sql: 'CREATE TABLE chores_chore (id TEXT PRIMARY KEY NOT NULL)' }] })],
      secrets: { CHORES_TOKEN: SECRET },
      setupComplete: false,
    });
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    await core.jobs.run('chores', 'count');
    expect(await core.db.orm.all(sql`SELECT id FROM chores_chore`)).toEqual([{ id: 'c1' }]);
    expect(logs.mock.calls.flat().join('\n')).not.toContain('setup code');
  });
});

describe('instance time zone', () => {
  const evening = () => counter('evening', { at: '19:00' });
  const typed = defineModule({
    id: 'typed',
    permissions: [],
    migrations: [],
    routes() {},
    jobs: [{ id: 'x', at: '19:00', run: async () => {} }],
  });

  it('runs daily jobs by the zone stored at setup', async () => {
    const job = evening();
    const core = await makeCore({ modules: [chores([job]), typed], secrets: { CHORES_TOKEN: SECRET } });
    await core.db.orm.insert(hkMeta).values({ key: TIME_ZONE_META, value: 'Europe/Amsterdam' });
    core.clock.now = utc('2026-06-10T16:59:00');
    expect(await core.jobs.tick()).toEqual([]);
    core.clock.now = utc('2026-06-10T17:00:00');
    expect(await core.jobs.tick()).toEqual(['chores/evening', 'typed/x']);
    expect(job.seen[0]!.timeZone).toBe('Europe/Amsterdam');
  });

  it('lets TIMEZONE override the zone from setup, and the admin state says which one is used', async () => {
    const job = evening();
    const core = await makeCore({ modules: [chores([job])], secrets: { CHORES_TOKEN: SECRET }, timeZone: 'America/New_York' });
    await core.db.orm.insert(hkMeta).values({ key: TIME_ZONE_META, value: 'Europe/Amsterdam' });
    core.clock.now = utc('2026-06-10T17:00:00');
    expect(await core.jobs.tick()).toEqual([]);
    core.clock.now = utc('2026-06-10T23:00:00');
    expect(await core.jobs.tick()).toEqual(['chores/evening']);
    const admin = await makeAdmin(core);
    const state = (await (await adminApi(core, admin, 'GET', '/state')).json()) as { timeZone: unknown };
    expect(state.timeZone).toEqual({ zone: 'America/New_York', source: 'variable' });
  });

  it('refuses a TIMEZONE that is not a zone, and falls back to UTC with a warning when none is known', async () => {
    const job = evening();
    const core = await makeCore({ modules: [chores([job])], secrets: { CHORES_TOKEN: SECRET }, timeZone: 'Nowhere/Special' });
    // Checking the name loads the runtime's time zone data, so it waits until a tick or the admin needs the zone.
    expect(logged(errors)).not.toContain('TIMEZONE');
    core.clock.now = utc('2026-06-10T19:00:00');
    expect(await core.jobs.tick()).toEqual(['chores/evening']);
    expect(logged(errors).match(/TIMEZONE "Nowhere\/Special" is not a time zone this runtime knows/g)).toHaveLength(1);
    expect(job.seen[0]!.timeZone).toBe('UTC');
    expect(logged(warnings)).toContain('no time zone is known');
    const admin = await makeAdmin(core);
    const state = (await (await adminApi(core, admin, 'GET', '/state')).json()) as { timeZone: unknown };
    expect(state.timeZone).toEqual({ zone: 'UTC', source: 'invalid', rejected: 'Nowhere/Special' });
  });

  it('accepts only names the runtime knows, in their canonical spelling', () => {
    expect(canonicalTimeZone('Europe/Amsterdam')).toBe('Europe/Amsterdam');
    expect(canonicalTimeZone(' UTC ')).toBe('UTC');
    for (const value of ['', 'Mars/Base', 'Europe/Amster dam', '../etc/passwd', 'x'.repeat(80), null, 3]) expect(canonicalTimeZone(value)).toBeNull();
  });

  it('ignores a stored zone the runtime does not know', async () => {
    const core = await makeCore({ modules: [chores([evening()])], secrets: { CHORES_TOKEN: SECRET } });
    await core.db.orm.run(sql`INSERT INTO ${hkMeta} (key, value) VALUES (${TIME_ZONE_META}, 'Mars/Base')`);
    const admin = await makeAdmin(core);
    const state = (await (await adminApi(core, admin, 'GET', '/state')).json()) as { timeZone: unknown };
    expect(state.timeZone).toEqual({ zone: 'UTC', source: 'default' });
    expect(await core.db.orm.select().from(hkMeta).where(eq(hkMeta.key, TIME_ZONE_META))).toHaveLength(1);
  });
});
