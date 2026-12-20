import { expect, test, type Page } from '@playwright/test';

const baseUrl = () => process.env.HK_E2E_BASE_URL!;
const inviteFor = (name: string) => (JSON.parse(process.env.HK_E2E_LINKS!) as Record<string, string>)[name]!;

async function join(page: Page, name: string): Promise<void> {
  await page.goto(inviteFor(name));
  await page.getByRole('button', { name: 'Join' }).click();
  await expect(page).toHaveURL(`${baseUrl()}/apps/notes/`);
}

async function call(page: Page, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: unknown }> {
  return page.evaluate(
    async ([p, i]) => {
      const res = await fetch(p, i);
      const text = await res.text();
      return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null };
    },
    [path, init] as const,
  );
}

test('a remote module forwards to the example service, which greets the person from the signed token', async ({ page }) => {
  await join(page, 'Gina');
  expect(await call(page, '/api/hello')).toEqual({
    status: 200,
    body: { message: 'Hello Gina, you may: hello.greet', person: { id: expect.any(String), name: 'Gina' }, permissions: ['hello.greet'], viewAs: false },
  });
  expect(await call(page, '/api/hello/echo?room=kitchen', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'lights on' })).toEqual({
    status: 200,
    body: { method: 'POST', path: '/echo', query: '?room=kitchen', body: 'lights on', contentType: 'text/plain' },
  });
  const headers = (await call(page, '/api/hello/headers')).body as { headers: string[] };
  expect(headers.headers).toContain('authorization');
  expect(headers.headers).not.toContain('cookie');
  expect(headers.headers).not.toContain('origin');

  const jwks = await (await fetch(`${baseUrl()}/api/hk/jwks`)).json();
  expect(jwks).toEqual({ keys: [expect.objectContaining({ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig' })] });
});

test('a person without the module permission gets 403', async ({ page }) => {
  await join(page, 'Hugo');
  expect(await call(page, '/api/hello')).toEqual({ status: 403, body: { error: 'forbidden' } });
  expect((await call(page, '/api/hello/echo', { method: 'POST', body: 'x' })).status).toBe(403);
});
