import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

const baseUrl = () => process.env.HK_E2E_BASE_URL!;
const inviteFor = (name: string) => (JSON.parse(process.env.HK_E2E_LINKS!) as Record<string, string>)[name]!;
const SESSION_COOKIE = '__Host-hk_session';

async function serviceWorkerControls(page: Page): Promise<void> {
  await page.waitForFunction(async () => {
    const registration = await navigator.serviceWorker.ready;
    return registration.active?.state === 'activated' && navigator.serviceWorker.controller !== null;
  });
}

/** Leaves data the way an app would: its own cache and the service worker's, web storage and a database. */
async function leaveAppData(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await (await caches.open('hk-apps')).put('/apps/hello/extra.json', new Response('{"secret":1}'));
    await (await caches.open('app-photos')).put('/apps/hello/photo.jpg', new Response('jpeg'));
    localStorage.setItem('app.draft', 'Buy milk');
    sessionStorage.setItem('app.scroll', '120');
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('app-db', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('notes');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('notes', 'readwrite');
        tx.objectStore('notes').put('private', 'n1');
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
      };
    });
  });
}

/**
 * What is left of it, apart from what the service worker keeps for itself (its precache and its
 * expiration database), the instance language and the id of the person signed in now.
 */
async function appData(page: Page): Promise<{ caches: string[]; local: string[]; session: number; databases: string[] }> {
  return page.evaluate(async () => ({
    caches: (await caches.keys()).filter((name) => name !== `workbox-precache-v2-${location.origin}/`).sort(),
    local: Object.keys(localStorage).filter((key) => key !== 'hk.locale' && key !== 'hk.person'),
    session: sessionStorage.length,
    databases: (await indexedDB.databases()).map((db) => db.name ?? '').filter((name) => name !== 'workbox-expiration').sort(),
  }));
}

const NOTHING = { caches: [], local: [], session: 0, databases: [] };

function watchClearSiteData(page: Page): string[] {
  const seen: string[] = [];
  page.on('response', (response) => {
    if (response.headers()['clear-site-data'] !== undefined) seen.push(response.url());
  });
  return seen;
}

test('a dead session: the welcome page clears what the app left, and a new join stays signed in', async ({ page, context }) => {
  const clearSiteData = watchClearSiteData(page);
  await page.goto(inviteFor('Quinn'));
  await page.getByRole('button', { name: 'Join' }).click();
  await expect(page.locator('#greeting')).toHaveText('Hello Quinn');
  await serviceWorkerControls(page);
  // A load the worker controls fills its page cache.
  await page.reload();
  await expect(page.locator('#greeting')).toHaveText('Hello Quinn');
  await leaveAppData(page);
  const before = await appData(page);
  expect(before.caches).toEqual(['app-photos', 'hk-apps', 'hk-pages']);
  expect(before.databases).toEqual(['app-db']);

  // What a revoked or replaced session looks like to the server: a token it doesn't know.
  const session = (await context.cookies()).find((c) => c.name === SESSION_COOKIE)!;
  // Leave the app first: its live connection would otherwise see the dead session and navigate by itself.
  await page.goto('about:blank');
  await context.addCookies([{ ...session, value: 'Z'.repeat(43) }]);
  await page.goto(`${baseUrl()}/`);
  await expect(page.getByRole('heading', { name: 'Welcome' })).toBeVisible();
  await expect.poll(() => appData(page)).toEqual(NOTHING);
  expect((await context.cookies()).filter((c) => c.name === SESSION_COOKIE)).toEqual([]);
  // The precache stays: it holds the framework's files (the offline page among them), never a person's data.
  expect(await page.evaluate(async () => (await caches.keys()).some((name) => name.startsWith('workbox-precache-')))).toBe(true);

  await page.goto(inviteFor('Ruth'));
  await page.getByRole('button', { name: 'Join' }).click();
  await expect(page.locator('#greeting')).toHaveText('Hello Ruth');
  await page.reload();
  await expect(page.locator('#greeting')).toHaveText('Hello Ruth');
  expect((await context.cookies()).filter((c) => c.name === SESSION_COOKIE)).toHaveLength(1);
  expect(clearSiteData).toEqual([]);
});

/**
 * A context without the service worker, in which the framework's own clearing script can't run (the
 * worker would serve it from its precache, past any route): what is cleared then was cleared by the
 * toolkit in the app.
 */
async function withoutClearScript(browser: Browser): Promise<{ context: BrowserContext; page: Page; blocked: () => number }> {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  let blocked = 0;
  await context.route('**/_hk/clear.js', (route) => {
    blocked++;
    return route.abort();
  });
  return { context, page: await context.newPage(), blocked: () => blocked };
}

async function joinHello(page: Page, name: string): Promise<void> {
  await page.goto(inviteFor(name));
  await page.getByRole('button', { name: 'Join' }).click();
  await expect(page.locator('#greeting')).toHaveText(`Hello ${name}`);
}

test('signing out clears what the app left, by itself', async ({ browser }) => {
  const { context, page, blocked } = await withoutClearScript(browser);
  const clearSiteData = watchClearSiteData(page);
  await page.goto(inviteFor('Sam'));
  await page.getByRole('button', { name: 'Join' }).click();
  await expect(page.locator('body[data-ready="true"]')).toHaveCount(1);
  await leaveAppData(page);

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(`${baseUrl()}/`);
  await expect(page.getByRole('heading', { name: 'Welcome' })).toBeVisible();
  expect(await appData(page)).toEqual(NOTHING);
  expect(blocked()).toBeGreaterThan(0);
  // Signing out replaced the app page in the history, so Back can't show it again.
  await page.goBack();
  expect(page.url()).not.toBe(`${baseUrl()}/apps/notes/`);
  expect(clearSiteData).toEqual([]);
  await context.close();
});

test('joining as someone else on a signed-in device clears the earlier person\'s data once the app loads', async ({ browser }) => {
  const { context, page } = await withoutClearScript(browser);
  await joinHello(page, 'Tess');
  await leaveAppData(page);
  await joinHello(page, 'Uma');
  await expect.poll(() => appData(page)).toEqual(NOTHING);
  await page.reload();
  await expect(page.locator('#greeting')).toHaveText('Hello Uma');
  await context.close();
});

test('a pairing code that replaces the device\'s session clears the earlier person\'s data once the app loads', async ({ browser, page }) => {
  await joinHello(page, 'Vic');
  await page.locator('#pair').click();
  await expect(page.locator('#pair-code')).toHaveText(/^[0-9]{4} [0-9]{4}$/);
  const code = (await page.locator('#pair-code').textContent())!.replace(' ', '');

  const other = await browser.newContext();
  const device = await other.newPage();
  await joinHello(device, 'Walt');
  await serviceWorkerControls(device);
  await leaveAppData(device);
  await device.evaluate((value) => {
    const form = document.createElement('form');
    form.method = 'post';
    form.action = '/pair';
    const input = document.createElement('input');
    input.name = 'code';
    input.value = value;
    form.append(input);
    document.body.append(form);
    form.submit();
  }, code);
  await expect(device.locator('#greeting')).toHaveText('Hello Vic');
  // The worker fills its page and file caches again for Vic; nothing of Walt's may be in them.
  await expect
    .poll(async () => ({ ...(await appData(device)), caches: (await appData(device)).caches.filter((name) => name !== 'hk-pages' && name !== 'hk-apps') }))
    .toEqual(NOTHING);
  expect(await device.evaluate(async () => (await (await caches.open('hk-apps')).keys()).map((r) => new URL(r.url).pathname))).not.toContain('/apps/hello/extra.json');
  await other.close();
});
