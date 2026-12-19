import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { d1Db } from '@housekey/cloudflare';
import { invites, people } from '@housekey/core';
import { completeSetup, emptyDb, serviceContext } from '../../../test/support/helpers';

const ORIGIN = 'https://example.com';

function fetchWorker(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(ORIGIN + path, init));
}

describe('Cloudflare Worker (src/worker.ts)', () => {
  it('migrates an empty database on the first request and runs the full join flow', async () => {
    await emptyDb();
    const first = await fetchWorker('/', { redirect: 'manual' });
    expect(first.status).toBe(302);
    expect(first.headers.get('Location')).toBe('/setup');

    const svc = serviceContext(d1Db(env.DB));
    await completeSetup(svc);
    const person = await people.createPerson(svc, { name: 'Grandma' });
    const invite = await invites.createInvite(svc, person.id);

    const page = await fetchWorker(`/join/${invite.token}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Hi Grandma');

    const joined = await fetchWorker(`/join/${invite.token}`, { method: 'POST', headers: { Origin: ORIGIN }, redirect: 'manual' });
    expect(joined.status).toBe(303);
    const cookie = joined.headers.get('Set-Cookie')!.split(';')[0]!;

    const me = await fetchWorker('/api/me', { headers: { Cookie: cookie } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ person: { id: person.id, name: 'Grandma' }, locale: 'en' });
  });

  it('serves framework assets from the ASSETS binding', async () => {
    const res = await env.ASSETS.fetch('https://example.com/_hk/hk.css');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('.hk-card');
  });
});
