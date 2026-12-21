import { env } from 'cloudflare:workers';
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createWorker, d1Db, type CloudflareEnv } from '@housekey/cloudflare';
import { hkJob, type HousekeyModule } from '@housekey/core/internal';
import testWorker from '../../../test/worker';
import { completeSetup, emptyDb, migratedDb, serviceContext } from '../../testing/src/helpers';

async function tick(worker: ExportedHandler<CloudflareEnv>, scheduledTime = Date.now(), workerEnv = env as CloudflareEnv): Promise<void> {
  const ctx = createExecutionContext();
  await worker.scheduled!(createScheduledController({ cron: '* * * * *', scheduledTime }), workerEnv, ctx);
  await waitOnExecutionContext(ctx);
}

describe('Cloudflare scheduled handler', () => {
  it('runs due module jobs through ctx.waitUntil, once per due time, at the time the cron event was for', async () => {
    await migratedDb();
    await completeSetup(serviceContext(d1Db(env.DB)));
    const runs: { now: number; timeZone: string }[] = [];
    const clock: HousekeyModule = {
      id: 'clock',
      permissions: [],
      migrations: [],
      routes() {},
      jobs: [
        {
          id: 'chime',
          every: 60,
          run: async (ctx) => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            runs.push({ now: ctx.now, timeZone: ctx.timeZone });
          },
        },
      ],
    };
    const worker = createWorker({ modules: [clock] });
    const scheduledTime = Math.floor(Date.now() / 60_000) * 60_000;
    await tick(worker, scheduledTime);
    expect(runs).toEqual([{ now: scheduledTime, timeZone: 'UTC' }]);
    const rows = await d1Db(env.DB).orm.select().from(hkJob);
    expect(rows).toEqual([{ module: 'clock', job: 'chime', lastRun: expect.any(Number), runningUntil: null }]);
    await tick(worker);
    expect(runs).toHaveLength(1);
  });

  it('returns without building the core or touching the database when no module has a job', async () => {
    await emptyDb();
    const read: PropertyKey[] = [];
    const watched = new Proxy(env as CloudflareEnv, {
      get(target, key, receiver) {
        read.push(key);
        return Reflect.get(target, key, receiver);
      },
    });
    await tick(testWorker, Date.now(), watched);
    expect(read).toEqual([]);
    const tables = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'").all();
    expect(tables.results).toEqual([]);
  });
});
