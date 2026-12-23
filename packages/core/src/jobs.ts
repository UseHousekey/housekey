import { sql } from 'drizzle-orm';
import type { HkDb } from './db.js';
import { livePublisher, type LivePlatform } from './live.js';
import type { HousekeyModule } from './modules.js';
import { notifier, pushBudget, type Notifier, type Notify, type PushBudget } from './notify.js';
import { hkJob } from './schema.js';
import { DEFAULT_TIME_ZONE, localTime } from './timezone.js';

/**
 * Code a module runs on its own: every few minutes (`every`) or once a day at a set time (`at`).
 * Exactly one of the two. A tick each minute runs the jobs that are due; a job that is still running
 * is not started again, and after downtime it runs once, never once per missed time.
 */
export interface ModuleJob<Secrets = Readonly<Record<string, string>>> {
  /** `^[a-z0-9][a-z0-9_-]{0,63}$`, unique within the module. */
  id: string;
  /** Minutes between runs, a whole number from 1 to 1440, counted from the minute the last run started. */
  every?: number;
  /**
   * `HH:MM` (24-hour) in the instance time zone: runs at the first tick at or after that time on a day
   * it hasn't run yet. On a day the clocks skip that time, it runs once the clocks pass it. A new job
   * whose time already passed today first runs tomorrow.
   */
  at?: string;
  /**
   * Does the work. A run gets at most 15 minutes, after which `signal` aborts; a run that throws is
   * logged (secrets replaced) and waits for its next due time. On Cloudflare's free plan an invocation
   * gets about 10 ms of CPU time, shared by all jobs due that minute: waiting on the network doesn't
   * count, but don't crunch much.
   */
  run(ctx: JobContext<Secrets>): Promise<void>;
}

/** What a job's `run` gets. */
export interface JobContext<Secrets = Readonly<Record<string, string>>> {
  /** This module's declared secrets by id, frozen. Never put a value in a message or a log line. */
  secrets: Secrets;
  db: HkDb;
  /**
   * Sends an event to the browsers subscribed to `topic`, one of this module's live topics, as
   * `c.publish` in a route does: only to people who hold the topic's permission, with `to` only to
   * those person ids.
   */
  publish(topic: string, data: unknown, options?: { to?: readonly string[] }): void;
  /**
   * Sends a notification to people's phones and computers, as `c.notify` in a route does; await it.
   * Throws a `TypeError` for wrong options.
   */
  notify: Notify;
  /** The time of the tick that started this run, in milliseconds since the epoch. */
  now: number;
  /** The instance time zone (an IANA name such as `Europe/Amsterdam`), for working out local times yourself. */
  timeZone: string;
  /** Aborted when the server stops or the run reaches 15 minutes. Stop then. */
  signal: AbortSignal;
}

export const JOB_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const AT_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const JOB_LIMITS = {
  maxEvery: 1440,
  /** How long a run may hold its job; another tick takes over a job whose run outlived this (a crash). */
  runMs: 15 * 60_000,
} as const;

const MINUTE_MS = 60_000;

/** Checks a module's `jobs` field; called by `validateModules()`. */
export function checkJobs(module: HousekeyModule, fail: (message: string) => void): void {
  if (module.jobs === undefined) return;
  if (!Array.isArray(module.jobs)) {
    fail('jobs must be a list');
    return;
  }
  const ids = new Set<string>();
  for (const job of module.jobs as unknown[]) {
    if (typeof job !== 'object' || job === null) {
      fail('each job must be { id, every or at, run }');
      continue;
    }
    const { id, every, at, run } = job as Record<string, unknown>;
    const where = `job "${String(id)}"`;
    if (typeof id !== 'string' || !JOB_ID_PATTERN.test(id)) fail(`${where}: the id must match ^[a-z0-9][a-z0-9_-]{0,63}$`);
    else if (ids.has(id)) fail(`${where} is declared twice`);
    else ids.add(id);
    if ((every === undefined) === (at === undefined)) fail(`${where}: give exactly one of every (minutes) or at ("HH:MM")`);
    else if (every !== undefined && !(Number.isInteger(every) && (every as number) >= 1 && (every as number) <= JOB_LIMITS.maxEvery)) {
      fail(`${where}: every must be a whole number of minutes from 1 to ${JOB_LIMITS.maxEvery}`);
    } else if (at !== undefined && (typeof at !== 'string' || !AT_PATTERN.test(at))) fail(`${where}: at must be a time "HH:MM" from 00:00 to 23:59`);
    if (typeof run !== 'function') fail(`${where}: run must be a function`);
  }
}

function atMinutes(at: string): number {
  const [, hours, minutes] = AT_PATTERN.exec(at)!;
  return Number(hours) * 60 + Number(minutes);
}

/**
 * Whether a job is due at `now`, given when its last run started (`null`: never). `every` counts whole
 * minutes from the last run; `at` is due from its time until the end of a local day it hasn't run on.
 */
export function isJobDue(job: Pick<ModuleJob, 'every' | 'at'>, lastRun: number | null, now: number, timeZone: string): boolean {
  if (job.every !== undefined) return lastRun === null || minuteOf(now) >= lastRun + job.every * MINUTE_MS;
  const target = atMinutes(job.at!);
  const today = localTime(now, timeZone);
  if (today.minutes < target) return false;
  if (lastRun === null) return true;
  const last = localTime(lastRun, timeZone);
  return !(last.date === today.date && last.minutes >= target);
}

function minuteOf(at: number): number {
  return Math.floor(at / MINUTE_MS) * MINUTE_MS;
}

export interface JobTickOptions {
  live?: LivePlatform;
  waitUntil(promise: Promise<unknown>): void;
  /** Reads the instance time zone; the returned function gives its name, worked out on first call. Read only when a tick needs it. */
  timeZone(): Promise<() => string>;
  /** Aborted when the server stops; no job starts after that, and every run's `signal` follows it. */
  signal?: AbortSignal;
  /** The tick's time (Cloudflare: the cron event's scheduled time); the clock's time when absent. */
  now?: number;
  /**
   * The process outlives a run (Node): a job this process is still running is not started again,
   * even after its claim ran out because the run ignores `signal`.
   */
  longLived?: boolean;
  /** Devices all `notify` calls of one tick may send to together; unlimited when absent. */
  pushDeviceLimit?: number;
}

interface ScheduledJob {
  module: HousekeyModule;
  job: ModuleJob;
  secrets: Readonly<Record<string, string>>;
  redact: (err: unknown) => unknown;
}

export interface JobSchedulerOptions {
  modules: readonly HousekeyModule[];
  db: HkDb;
  clock: () => number;
  secrets: ReadonlyMap<string, Readonly<Record<string, string>>>;
  /** Modules with a required secret that isn't set: their jobs don't run. */
  unconfigured: ReadonlySet<string>;
  redactor: (moduleId: string) => (err: unknown) => unknown;
  notifier?: Notifier;
}

/**
 * Runs the jobs of every configured module. Each tick reads the job table once, then claims each due
 * job with one conditional update, so of several ticks at once (two Workers, several Node processes on
 * one database) exactly one runs it.
 */
export class JobScheduler {
  readonly #jobs: ScheduledJob[];
  readonly #db: HkDb;
  readonly #clock: () => number;
  readonly #notifier: Notifier | undefined;
  readonly #running = new Set<string>();
  readonly #warnedOverrun = new Set<string>();

  constructor(options: JobSchedulerOptions) {
    this.#db = options.db;
    this.#clock = options.clock;
    this.#notifier = options.notifier;
    this.#jobs = [];
    for (const module of options.modules) {
      const jobs = module.jobs ?? [];
      if (jobs.length === 0) continue;
      if (options.unconfigured.has(module.id)) {
        console.error(`housekey: module "${module.id}" is not configured, so its jobs don't run until its secrets are set`);
        continue;
      }
      const redact = options.redactor(module.id);
      for (const job of jobs) this.#jobs.push({ module, job, secrets: options.secrets.get(module.id) ?? Object.freeze({}), redact });
    }
  }

  /** Whether any configured module has a job; without one a tick does nothing at all. */
  get hasJobs(): boolean {
    return this.#jobs.length > 0;
  }

  /** Whether a module has an `at` job, which needs the instance time zone. */
  get hasDailyJobs(): boolean {
    return this.#jobs.some(({ job }) => job.at !== undefined);
  }

  /** Starts every due job and resolves, with their `<module>/<job>` names, once all of them finished. */
  async tick(options: JobTickOptions): Promise<string[]> {
    if (this.#jobs.length === 0 || options.signal?.aborted) return [];
    const now = options.now ?? this.#clock();
    const { orm } = this.#db;
    const rows = await orm.select().from(hkJob);
    // Reading the zone costs a query and, in a fresh isolate, loading the runtime's time zone data.
    // Only `at` jobs need it to tell whether they are due; other jobs only once one of them runs.
    const zoneOf = this.hasDailyJobs ? await options.timeZone() : null;
    const dailyZone = zoneOf?.() ?? null;
    const due: ((timeZone: () => string) => Promise<string | null>)[] = [];
    const known = new Map(rows.map((row) => [`${row.module}/${row.job}`, row]));
    const runs: Promise<string | null>[] = [];
    const budget = pushBudget(options.pushDeviceLimit);
    for (const scheduled of this.#jobs) {
      const { module, job } = scheduled;
      const name = `${module.id}/${job.id}`;
      const row = known.get(name);
      if (row?.runningUntil != null && row.runningUntil > now) continue;
      if (options.longLived && this.#running.has(name)) {
        if (!this.#warnedOverrun.has(name)) {
          this.#warnedOverrun.add(name);
          console.warn(`housekey: module ${module.id}: job ${job.id} is still running after ${JOB_LIMITS.runMs / 60_000} minutes although its signal aborted; it is not started again until that run ends`);
        }
        continue;
      }
      if (row === undefined && job.at !== undefined && localTime(now, dailyZone!).minutes > atMinutes(job.at)) {
        runs.push(this.#recordAsRun(scheduled, now).then(() => null));
        continue;
      }
      const lastRun = row?.lastRun ?? null;
      if (!isJobDue(job, lastRun, now, dailyZone ?? DEFAULT_TIME_ZONE)) continue;
      const takeover = row?.runningUntil != null;
      due.push((timeZone) => this.#claimAndRun(scheduled, row === undefined, lastRun, takeover, now, timeZone, options, budget).then((ran) => (ran ? name : null)));
    }
    if (due.length > 0) {
      const timeZone = zoneOf ?? (await options.timeZone());
      runs.push(...due.map((start) => start(timeZone)));
    }
    return (await Promise.all(runs)).filter((name): name is string => name !== null);
  }

  /** A new daily job whose time already passed today counts as run today, so deploying in the evening doesn't send the morning's run. */
  async #recordAsRun({ module, job, redact }: ScheduledJob, now: number): Promise<void> {
    try {
      await this.#db.orm.run(sql`INSERT INTO ${hkJob} (module, job, last_run, running_until) VALUES (${module.id}, ${job.id}, ${minuteOf(now)}, NULL) ON CONFLICT DO NOTHING`);
    } catch (err) {
      console.error(`housekey: module ${module.id}: job ${job.id} could not be scheduled`, redact(err));
    }
  }

  async #claimAndRun(scheduled: ScheduledJob, insert: boolean, lastRun: number | null, takeover: boolean, now: number, timeZone: () => string, options: JobTickOptions, budget: PushBudget | undefined): Promise<boolean> {
    const { module, job } = scheduled;
    const { orm } = this.#db;
    const name = `${module.id}/${job.id}`;
    const lease = now + JOB_LIMITS.runMs;
    try {
      if (insert) await orm.run(sql`INSERT INTO ${hkJob} (module, job, last_run, running_until) VALUES (${module.id}, ${job.id}, NULL, NULL) ON CONFLICT DO NOTHING`);
      if (options.signal?.aborted) return false;
      // Compared with the last run this tick read: a tick that claimed it meanwhile changed it.
      const claimed = await orm.all<{ job: string }>(sql`UPDATE ${hkJob} SET last_run = ${minuteOf(now)}, running_until = ${lease}
        WHERE module = ${module.id} AND job = ${job.id} AND last_run IS ${lastRun} AND (running_until IS NULL OR running_until <= ${now})
        RETURNING job`);
      if (claimed.length === 0) return false;
    } catch (err) {
      console.error(`housekey: module ${module.id}: job ${job.id} could not be scheduled`, scheduled.redact(err));
      return false;
    }
    if (takeover) console.warn(`housekey: module ${module.id}: job ${job.id}'s previous run did not finish (stopped or crashed); running it again`);
    this.#running.add(name);
    try {
      await this.#run(scheduled, now, timeZone, options, budget);
    } finally {
      this.#running.delete(name);
      this.#warnedOverrun.delete(name);
      try {
        await orm.run(sql`UPDATE ${hkJob} SET running_until = NULL WHERE module = ${module.id} AND job = ${job.id} AND running_until = ${lease}`);
      } catch (err) {
        console.error(
          `housekey: module ${module.id}: job ${job.id} ran, but its claim could not be cleared, so it runs again only after ${JOB_LIMITS.runMs / 60_000} minutes`,
          scheduled.redact(err),
        );
      }
    }
    return true;
  }

  async #run(scheduled: ScheduledJob, now: number, timeZone: () => string, options: JobTickOptions, budget: PushBudget | undefined): Promise<void> {
    const { module, job } = scheduled;
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, JOB_LIMITS.runMs);
    if (options.signal?.aborted) abort();
    options.signal?.addEventListener('abort', abort);
    try {
      await job.run({
        secrets: scheduled.secrets,
        db: this.#db,
        publish: livePublisher(module, options.live, options.waitUntil, false),
        notify: notifier(module, this.#notifier, { budget }),
        now,
        get timeZone() {
          return timeZone();
        },
        signal: controller.signal,
      });
    } catch (err) {
      console.error(`housekey: module ${module.id}: job ${job.id} failed`, scheduled.redact(err));
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
    }
  }
}
