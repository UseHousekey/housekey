import { devices, expect, test, type Page } from '@playwright/test';
import { executeSql, INSTANCE } from './server';

const baseUrl = () => process.env.HK_E2E_BASE_URL!;
const inviteFor = (name: string) => (JSON.parse(process.env.HK_E2E_LINKS!) as Record<string, string>)[name]!;

async function join(page: Page, name: string): Promise<void> {
  await page.goto(inviteFor(name));
  await expect(page.getByRole('heading', { name: `Hi ${name}` })).toBeVisible();
  await page.getByRole('button', { name: 'Join' }).click();
}

async function serviceWorkerControls(page: Page): Promise<void> {
  await page.waitForFunction(async () => {
    const registration = await navigator.serviceWorker.ready;
    return registration.active?.state === 'activated' && navigator.serviceWorker.controller !== null;
  });
}

async function pageCacheKeys(page: Page): Promise<string[]> {
  return page.evaluate(async () => (await (await caches.open('hk-pages')).keys()).map((r) => {
    const url = new URL(r.url);
    return url.pathname + url.search;
  }));
}

async function me(page: Page): Promise<{ person: { name: string }; app: { id: string } | null }> {
  return page.evaluate(async () => (await fetch('/api/me')).json());
}

test('join with the real form posts, loads the app at /apps/<id>/ with its manifest and registers the service worker', async ({ page }) => {
  await page.goto(inviteFor('Alice'));
  await expect(page.locator('link[rel="stylesheet"][href="/_hk/theme/hello.css"]')).toHaveCount(1);
  await expect(page.getByRole('heading', { name: 'Hi Alice, welcome to Hello!' })).toBeVisible();
  await expect(page.locator('img.hk-app-icon')).toHaveAttribute('src', '/apps/hello/icon-512.png');
  expect(await page.locator('img.hk-image').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(240);
  await expect(page.locator('meta[property="og:title"]')).toHaveAttribute('content', 'Invitation to Hello (test fixture)');
  await expect(page.locator('meta[property="og:description"]')).toHaveAttribute('content', 'Hi, welcome to Hello!');
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute('content', `${baseUrl()}/apps/hello/icon-512.png`);
  const post = page.waitForRequest((r) => r.method() === 'POST' && r.url().includes('/join/'));
  await page.getByRole('button', { name: 'Join' }).click();
  expect((await post).headers()['origin']).toBe(baseUrl());

  await expect(page).toHaveURL(`${baseUrl()}/apps/hello/`);
  await expect(page.locator('#greeting')).toHaveText('Hello Alice');
  const manifest = await page.locator('link[rel="manifest"]').getAttribute('href');
  expect(manifest).toMatch(/^\/manifest\/hello\.webmanifest\?v=[0-9a-f]{16}$/);
  const manifestBody = await (await page.request.get(baseUrl() + manifest)).json();
  expect(manifestBody).toMatchObject({ id: '/', start_url: '/', name: 'Hello (test fixture)' });
  await serviceWorkerControls(page);
  expect(await page.evaluate(() => localStorage.getItem('hk.locale'))).toBe('en');
});

test('a join.html page on a phone in a chat app: the notice, the app styles under a strict policy, a preview fetch first, then Join lands in the app', async ({ browser, request }) => {
  const link = inviteFor('Bea');
  const preview = await request.get(link, { headers: { 'User-Agent': 'WhatsApp/2.24.21.83 i' } });
  expect(preview.status()).toBe(200);
  expect(await preview.text()).toContain('<meta property="og:title" content="Invitation to Second (test fixture)">');

  const context = await browser.newContext({ ...devices['iPhone 13'], userAgent: `${devices['iPhone 13'].userAgent} WhatsApp/2.24.21.83` });
  const page = await context.newPage();
  const violations: string[] = [];
  page.on('console', (message) => {
    if (/Content Security Policy/i.test(message.text())) violations.push(message.text());
  });
  const response = await page.goto(link);
  expect(response!.headers()['content-security-policy']).toContain(
    `default-src 'none'; script-src ${baseUrl()}/_hk/clear.js; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; style-src `,
  );
  expect(response!.headers()['referrer-policy']).toBe('same-origin');
  expect(response!.headers()['x-robots-tag']).toBe('noindex');
  await expect(page.getByRole('heading', { name: 'Hi Bea' })).toBeVisible();
  await expect(page.getByText('This link is open inside another app.')).toBeVisible();
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(11, 31, 18)');
  await expect(page.locator('main.card')).toHaveCSS('text-align', 'center');
  expect(await page.locator('main.card img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(512);
  expect(violations).toEqual([]);

  const help = page.waitForRequest((r) => r.url().endsWith('/apps/second/help.html'));
  await page.getByRole('link', { name: 'Help' }).click();
  expect((await help).headers()['referer']).toBeUndefined();
  await expect(page.getByRole('heading', { name: 'Help' })).toBeVisible();
  await page.goBack();

  await page.getByRole('button', { name: 'Join' }).click();
  await expect(page).toHaveURL(`${baseUrl()}/apps/second/`);
  await expect(page.locator('#greeting')).toHaveText('Second app for Bea');
  await context.close();
});

test('static files get the headers from the asset root _headers file', { tag: '@instance' }, async ({ request }) => {
  // The app file comes from the starter's own app on an instance, from the notes example here.
  const app = INSTANCE ? 'full-house' : 'notes';
  for (const path of ['/_hk/hk.css', '/_hk/offline.html', '/sw.js', `/apps/${app}/manifest.webmanifest`]) {
    const headers = (await request.get(baseUrl() + path)).headers();
    expect(headers['x-content-type-options'], path).toBe('nosniff');
    expect(headers['x-frame-options'], path).toBe('DENY');
    expect(headers['content-security-policy'], path).toBe("object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
  }
});

test('offline: every path of a visited app works, another app shows the offline page, and `/` covers its own app', async ({ page, context }) => {
  await join(page, 'Carol');
  await expect(page.locator('#greeting')).toHaveText('Hello Carol');
  await serviceWorkerControls(page);
  // The first load ran before the service worker controlled the page; a controlled load fills the caches.
  await page.reload();
  await expect(page.locator('#greeting')).toHaveText('Hello Carol');
  await page.goto(`${baseUrl()}/apps/hello/a?x=1`);
  await expect(page.locator('#app-id')).toHaveText('hello');
  await page.goto(`${baseUrl()}/apps/hello/b`);
  await expect(page.locator('#app-id')).toHaveText('hello');
  expect(await pageCacheKeys(page)).toEqual(['/apps/hello/']);

  await context.setOffline(true);
  await page.goto(`${baseUrl()}/apps/hello/never/visited`);
  await expect(page.locator('#app-id')).toHaveText('hello');

  await page.goto(`${baseUrl()}/apps/second/`);
  await expect(page.getByRole('heading', { name: "You're offline" })).toBeVisible();
  await context.setOffline(false);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('#greeting')).toHaveText('Hello Carol');
  await page.goto(`${baseUrl()}/`);
  await expect(page.locator('#app-id')).toHaveText('hello');
  await expect.poll(async () => (await pageCacheKeys(page)).sort()).toEqual(['/', '/apps/hello/']);

  // Without its own entry, an app path falls back to the cached `/` when that serves the same app.
  await page.evaluate(async () => (await caches.open('hk-pages')).delete('/apps/hello/'));
  await context.setOffline(true);
  await page.goto(`${baseUrl()}/apps/hello/`);
  await expect(page.locator('#app-id')).toHaveText('hello');
  await context.setOffline(false);
});

test('a pairing code entered in a second browser context creates a session for the same person', async ({ page, browser }) => {
  await join(page, 'Dave');
  await expect(page.locator('#greeting')).toHaveText('Hello Dave');
  await page.locator('#pair').click();
  await expect(page.locator('#pair-code')).toHaveText(/^[0-9]{4} [0-9]{4}$/);
  const shown = (await page.locator('#pair-code').textContent())!;

  // Only iPhones and iPads get the form: elsewhere the installed app shares the browser's sign-in.
  const desktop = await (await browser.newContext()).newPage();
  await desktop.goto(`${baseUrl()}/`);
  await expect(desktop.locator('form[action="/pair"]')).toHaveCount(0);
  const iphone = { userAgent: devices['iPhone 13'].userAgent };
  const installed = await browser.newContext(iphone);
  const app = await installed.newPage();
  await app.goto(`${baseUrl()}/`);
  await expect(app.locator('form[action="/pair"]')).toHaveCount(1);
  // The code form is only visible in standalone display mode, which Playwright can't emulate.
  const post = app.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/pair'));
  await app.evaluate((code) => {
    const form = document.querySelector<HTMLFormElement>('form[action="/pair"]')!;
    form.querySelector('input')!.value = code;
    form.requestSubmit();
  }, shown);
  expect((await post).headers()['origin']).toBe(baseUrl());
  await expect(app).toHaveURL(`${baseUrl()}/apps/hello/`);
  await expect(app.locator('#greeting')).toHaveText('Hello Dave');
  expect((await me(app)).person.name).toBe('Dave');

  const reuse = await (await browser.newContext(iphone)).newPage();
  await reuse.goto(`${baseUrl()}/`);
  await reuse.evaluate((code) => {
    const form = document.querySelector<HTMLFormElement>('form[action="/pair"]')!;
    form.querySelector('input')!.value = code;
    form.requestSubmit();
  }, shown);
  await expect(reuse.getByText('That code did not work')).toBeVisible();
  await installed.close();
});

test('an app switch reloads the open app into the newly assigned one', async ({ page }) => {
  await page.clock.install();
  await join(page, 'Bob');
  await expect(page.locator('#greeting')).toHaveText('Second app for Bob');
  expect((await me(page)).app?.id).toBe('second');

  executeSql("UPDATE hk_person SET app_id = 'hello' WHERE name = 'Bob'");
  await page.clock.fastForward('01:01');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.locator('#greeting')).toHaveText('Hello Bob');
  await expect(page).toHaveURL(`${baseUrl()}/apps/hello/`);
});

test('joining as someone else on a signed-in device shows who it is signed in as and switches', async ({ page }) => {
  await join(page, 'Eve');
  await expect(page.getByRole('heading', { name: 'Hi Eve' })).toBeVisible();
  await expect(page.getByText('No app has been assigned to you yet')).toBeVisible();

  await page.goto(inviteFor('Frank'));
  await expect(page.getByText('This device is signed in as Eve. Joining switches it to Frank.')).toBeVisible();
  await page.getByRole('button', { name: 'Join' }).click();
  await expect(page.locator('#greeting')).toHaveText('Hello Frank');
  expect((await me(page)).person.name).toBe('Frank');
});
