import { env } from 'cloudflare:workers';
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorker, type CloudflareEnv } from '@housekey/cloudflare';
import { webauthn, type HousekeyModule } from '@housekey/core/internal';
import { joinAs, makeCore, ORIGIN } from '../../testing/src/helpers';

/** The Worker environment, with a database that records each statement it runs (a batch runs several in one call). */
function counted(): { env: CloudflareEnv; statements: string[] } {
  const statements: string[] = [];
  const watched = new WeakMap<object, { statement: D1PreparedStatement; sql: string }>();
  const watch = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, key) {
        if (key === 'bind') return (...values: unknown[]) => watch(target.bind(...values), sql);
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        if (key === 'all' || key === 'run' || key === 'raw' || key === 'first') statements.push(sql);
        return value.bind(target);
      },
    });
    watched.set(proxy, { statement, sql });
    return proxy;
  };
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => watch(target.prepare(sql), sql);
      if (key === 'batch') {
        return (batch: D1PreparedStatement[]) => {
          const plain = batch.map((proxy) => watched.get(proxy)!);
          statements.push(...plain.map(({ sql }) => sql));
          return target.batch(plain.map(({ statement }) => statement));
        };
      }
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { env: { ...(env as CloudflareEnv), DB: db }, statements };
}

function refresher(): HousekeyModule & { runs: number } {
  const module = {
    id: 'meter',
    permissions: [],
    migrations: [],
    routes() {},
    jobs: [{ id: 'refresh', every: 10, run: async () => void module.runs++ }],
    runs: 0,
  };
  return module;
}

async function tick(worker: ExportedHandler<CloudflareEnv>, workerEnv: CloudflareEnv, scheduledTime: number): Promise<void> {
  const ctx = createExecutionContext();
  await worker.scheduled!(createScheduledController({ cron: '* * * * *', scheduledTime }), workerEnv, ctx);
  await waitOnExecutionContext(ctx);
}

// Workers bill CPU time per invocation, and a quiet instance starts a new isolate for many of them, so
// the first request and the cron tick of an isolate must stay cheap. CPU time can't be measured here
// (Date.now() only advances across I/O), so these count the work that makes them expensive:
// database statements, the runtime's time zone data (loading it costs more than the rest of a tick)
// and the WebAuthn library (half the bundle, which builds certificate schemas as it loads).
describe('a new Worker isolate', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('answers its first request without loading the passkey library or time zone data', async () => {
    const core = await makeCore({ modules: [refresher()] });
    const alice = await joinAs(core, 'Alice');
    const formats = vi.spyOn(Intl, 'DateTimeFormat');
    const worker = createWorker({ modules: [refresher()] });
    const { env: workerEnv, statements } = counted();
    const ctx = createExecutionContext();
    const res = await worker.fetch!(new Request(`${ORIGIN}/api/me`, { headers: { Cookie: `__Host-hk_session=${alice.token}` } }) as never, workerEnv, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    // Migrations check (2), setup, the session with roles and overrides (one batch of 3), its renewal.
    expect(statements.length, statements.join('\n')).toBeLessThanOrEqual(7);
    expect(formats).not.toHaveBeenCalled();
    expect(webauthn.libraryLoaded()).toBe(false);
  });

  it('runs a cron tick without a due job in a few statements, without reading the time zone', async () => {
    const first = refresher();
    await makeCore({ modules: [first] });
    const start = Math.floor(Date.now() / 60_000) * 60_000;
    await tick(createWorker({ modules: [first] }), env as CloudflareEnv, start);
    expect(first.runs).toBe(1);
    const formats = vi.spyOn(Intl, 'DateTimeFormat');
    const fresh = refresher();
    const { env: workerEnv, statements } = counted();
    await tick(createWorker({ modules: [fresh] }), workerEnv, start + 60_000);
    expect(fresh.runs).toBe(0);
    // Migrations check (2), setup, the job table.
    expect(statements.length, statements.join('\n')).toBeLessThanOrEqual(4);
    expect(statements.join('\n')).not.toContain('hk_meta');
    expect(formats).not.toHaveBeenCalled();
  });

  it('runs a due job that never reads its time zone without loading time zone data', async () => {
    const module = refresher();
    await makeCore({ modules: [module] });
    const formats = vi.spyOn(Intl, 'DateTimeFormat');
    await tick(createWorker({ modules: [module] }), env as CloudflareEnv, Math.floor(Date.now() / 60_000) * 60_000);
    expect(module.runs).toBe(1);
    expect(formats).not.toHaveBeenCalled();
  });
});
