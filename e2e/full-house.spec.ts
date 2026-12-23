import { rmSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import { devices, expect, test, type Browser, type BrowserContext, type Locator, type Page, type Route } from '@playwright/test';
import { freePort, INSTANCE, ONE_APP_PERSIST_DIR, querySql, startServer, stopProcessTree, waitForServer } from './server';

// The starter's own app, Full house, on an owner's instance from an empty database. This repository
// has no copy of that app, so these tests run only against an instance (npm run test:starter). They
// assert the starter app's markup (nav#windows, #toast, the menu): change them with the starter's app.
test.skip(!INSTANCE, 'needs an instance made from the starter (npm run test:starter)');
test.describe.configure({ mode: 'serial' });

let server: ChildProcess | null = null;
let baseUrl = '';
/** The admin page of the first test, signed in with a passkey; the tests after it use its admin API. */
let owner: Page | null = null;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  rmSync(ONE_APP_PERSIST_DIR, { recursive: true, force: true });
  const port = await freePort();
  baseUrl = `http://localhost:${port}`;
  server = await startServer(port, ONE_APP_PERSIST_DIR, { oneApp: true, inspector: true });
  await waitForServer(baseUrl);
});

test.afterAll(async () => {
  await owner?.context().close();
  if (server) stopProcessTree(server);
});

async function withPasskeys(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
}

function section(page: Page, heading: string): Locator {
  return page.locator('section.panel').filter({ has: page.getByRole('heading', { name: heading, exact: true }) });
}

/** A window of the house by its accessible name; the 3D view may fall back to a list, but this list is always there. */
function houseWindow(page: Page, name: string): Locator {
  return page.locator('nav#windows button[data-person]').and(page.getByRole('button', { name, exact: true }));
}

const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';

/** Full house's one-time invitation to add it to the home screen. */
function invitation(page: Page): Locator {
  return page.getByRole('dialog', { name: 'Experience Full house as intended' });
}

/**
 * Chrome's install offer, which a headless browser never sends: dispatched on every page of the
 * context, with a prompt() that counts its calls instead of showing a dialog.
 */
async function fakeInstallOffer(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    addEventListener('DOMContentLoaded', () => {
      const offer = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
        prompt: async () => {
          const counted = window as { prompted?: number };
          counted.prompted = (counted.prompted ?? 0) + 1;
        },
        userChoice: Promise.resolve({ outcome: 'dismissed', platform: 'web' }),
      });
      dispatchEvent(offer);
      (window as { offerHeldBack?: boolean }).offerHeldBack = offer.defaultPrevented;
    });
  });
}

function personTab(page: Page, name: string): Locator {
  return page.getByRole('navigation', { name: /sections$/ }).getByRole('link', { name: new RegExp(`^${name}`) });
}

async function addPerson(admin: Page, name: string): Promise<void> {
  await admin.getByRole('navigation', { name: 'Menu' }).getByRole('link', { name: 'People' }).click();
  await admin.getByRole('button', { name: 'Add person' }).click();
  await section(admin, 'Add a person').getByLabel('Name').fill(name);
  await section(admin, 'Add a person').getByRole('button', { name: 'Create' }).click();
  await expect(admin.getByRole('heading', { name, level: 1 })).toBeVisible();
}

test('Full house: setup, invite, join, live light, read-only view-as and manifest', { tag: '@instance' }, async ({ browser }) => {
  test.setTimeout(180_000);
  const adminContext = await browser.newContext();
  const admin = await adminContext.newPage();
  await withPasskeys(adminContext, admin);

  await admin.goto(baseUrl);
  await expect(admin).toHaveURL(`${baseUrl}/setup`);
  const code = querySql<{ generated_code: string }>('SELECT generated_code FROM hk_setup', ONE_APP_PERSIST_DIR)[0]!.generated_code;
  await admin.getByLabel('Setup code').fill(code);
  await admin.getByRole('button', { name: 'Continue' }).click();
  await admin.getByLabel('Your name').fill('Alice');
  await admin.getByRole('button', { name: 'Create passkey' }).click();
  await expect(admin.getByRole('heading', { name: 'People', exact: true })).toBeVisible();

  await addPerson(admin, 'Grandma');
  await personTab(admin, 'Advanced').click();
  const settings = section(admin, 'Settings (JSON)');
  await settings.getByLabel('Settings (JSON)').fill('{"simpleMode": true}');
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(settings.getByText('Saved.')).toBeVisible();
  await personTab(admin, 'Devices').click();
  await section(admin, 'Invite link').getByRole('button', { name: 'Create invite link' }).click();
  const invite = await admin.getByTestId('invite-url').inputValue();

  // A name that would run a script if it were rendered as HTML: it must show as plain text.
  const odd = '<img src=x onerror=window.injected=1>';
  await addPerson(admin, odd);
  await personTab(admin, 'Devices').click();
  await section(admin, 'Invite link').getByRole('button', { name: 'Create invite link' }).click();
  const oddInvite = await admin.getByTestId('invite-url').inputValue();
  // Bob never joins: his window stays dark, also after the admin views the app as him.
  await addPerson(admin, 'Bob');

  const alice = await adminContext.newPage();
  await alice.goto(baseUrl);
  await expect(alice).toHaveURL(`${baseUrl}/apps/full-house/`);
  await expect(alice.locator('body[data-ready="true"]')).toHaveCount(1);
  await expect(houseWindow(alice, 'You, light on')).toHaveCount(1);
  await expect(houseWindow(alice, 'Grandma, still dark')).toHaveCount(1);
  await expect(houseWindow(alice, 'Bob, still dark')).toHaveCount(1);

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: ANDROID });
  const grandma = await phone.newPage();
  await grandma.goto(invite);
  await expect(grandma.getByText('Your window is ready, Grandma. Join, and your light comes on.')).toBeVisible();
  await grandma.getByRole('button', { name: 'Join' }).click();
  await expect(grandma).toHaveURL(`${baseUrl}/apps/full-house/`);
  await expect(grandma.locator('body[data-ready="true"]')).toHaveCount(1);
  await expect(houseWindow(grandma, 'You, light on')).toHaveCount(1);
  // Simple mode: no menu.
  await expect(grandma.locator('#top button.menu')).toHaveCount(0);

  // Alice's app, open all along, hears about it through live updates.
  await expect(alice.locator('#toast')).toHaveText('Grandma’s light is on');
  await expect(houseWindow(alice, 'Grandma, light on')).toHaveCount(1);

  // On an iPhone in Safari, the menu offers a pairing code, which signs in the installed app as the same person.
  const safari = await browser.newContext({ ...devices['iPhone 13'] });
  const iphone = await safari.newPage();
  await iphone.goto(oddInvite);
  await iphone.getByRole('button', { name: 'Join' }).click();
  await expect(iphone).toHaveURL(`${baseUrl}/apps/full-house/`);
  await expect(iphone.locator('body[data-ready="true"]')).toHaveCount(1);
  // Safari can only add the app by hand: Full house invites once, and "Use in browser" ends that for good.
  await expect(invitation(iphone)).toBeVisible();
  await invitation(iphone).getByRole('button', { name: 'Use in browser' }).click();
  await expect(invitation(iphone)).toHaveCount(0);
  await iphone.reload();
  await expect(iphone.locator('body[data-ready="true"]')).toHaveCount(1);
  await expect(invitation(iphone)).toHaveCount(0);
  await expect(houseWindow(alice, `${odd}, light on`)).toHaveCount(1);
  await alice.getByRole('button', { name: 'Menu' }).click();
  await expect(alice.locator('#sheet .people').getByRole('button', { name: odd, exact: true })).toBeVisible();
  await alice.getByRole('button', { name: 'Close' }).click();
  for (const page of [alice, iphone]) expect(await page.evaluate(() => (window as { injected?: number }).injected)).toBeUndefined();
  await iphone.getByRole('button', { name: 'Menu' }).click();
  await expect(iphone.locator('#sheet').getByRole('button', { name: 'Add to home screen' })).toBeVisible();
  // The code is shown in a closed shadow root, so it is read from the response the button causes.
  const created = iphone.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/me/pair-code'));
  await iphone.getByRole('button', { name: 'Show a pairing code' }).click();
  const { code: pairCode } = (await (await created).json()) as { code: string };
  expect(pairCode).toMatch(/^[0-9]{8}$/);
  const installed = await browser.newContext({ ...devices['iPhone 13'] });
  const app = await installed.newPage();
  await app.goto(`${baseUrl}/`);
  // The code form is only visible in standalone display mode, which Playwright can't emulate.
  await app.evaluate((value) => {
    const form = document.querySelector<HTMLFormElement>('form[action="/pair"]')!;
    form.querySelector('input')!.value = value;
    form.requestSubmit();
  }, pairCode);
  await expect(app).toHaveURL(`${baseUrl}/apps/full-house/`);
  await expect(app.locator('body[data-ready="true"]')).toHaveCount(1);
  expect(await app.evaluate(async () => ((await (await fetch('/api/me')).json()) as { person: { name: string } }).person.name)).toBe(odd);
  await installed.close();
  await safari.close();

  const manifestHref = await grandma.locator('link[rel="manifest"]').getAttribute('href');
  expect(manifestHref).toMatch(/^\/manifest\/full-house\.webmanifest\?v=[0-9a-f]+$/);
  const manifest = await (await grandma.request.get(`${baseUrl}${manifestHref}`)).json();
  expect(manifest).toMatchObject({ id: '/', start_url: '/', name: 'Full house' });

  // View-as is read-only: opening the app as Bob does not light his window, nor invite to install.
  await fakeInstallOffer(adminContext);
  await fakeInstallOffer(phone);
  await admin.reload();
  const confirm = admin.getByRole('button', { name: 'Confirm with passkey' });
  // After the reload the admin page can take a while on a busy wrangler dev.
  await expect(admin.getByRole('heading', { name: 'Bob', level: 1 }).or(confirm)).toBeVisible({ timeout: 30_000 });
  if (await confirm.isVisible()) await confirm.click();
  await expect(admin.getByRole('heading', { name: 'Bob', level: 1 })).toBeVisible();
  await admin.locator('.person-head').getByRole('button', { name: 'View as Bob' }).click();
  const viewAsTab = adminContext.waitForEvent('page');
  await admin.locator('.person-head').getByRole('link', { name: "Open Bob's app" }).click();
  const viewing = await viewAsTab;
  await expect(viewing.locator('[data-hk-view-as]')).toHaveCount(1);
  await expect(viewing.locator('body[data-ready="true"]')).toHaveCount(1);
  await expect(invitation(viewing)).toHaveCount(0);
  const bob = await viewing.evaluate(async () => ((await (await fetch('/api/house')).json()) as { people: { name: string; lit: boolean }[] }).people.find((p) => p.name === 'Bob'));
  expect(bob?.lit).toBe(false);
  await viewing.close();
  await admin.locator('.person-head').getByRole('button', { name: 'Stop viewing' }).click();
  await expect(admin.getByText('Viewing the app as Bob.')).toHaveCount(0);

  await alice.reload();
  await expect(alice.locator('body[data-ready="true"]')).toHaveCount(1);
  await expect(houseWindow(alice, 'Grandma, light on')).toHaveCount(1);
  await expect(houseWindow(alice, 'Bob, still dark')).toHaveCount(1);

  // Full house offers installing itself ("install": "own"), so the browser's own banner is held back.
  expect(await alice.evaluate(() => (window as { offerHeldBack?: boolean }).offerHeldBack)).toBe(true);
  // On a computer there is no full-screen invitation, only "Install app" in the menu, which opens the browser's dialog.
  await expect(invitation(alice)).toHaveCount(0);
  await alice.getByRole('button', { name: 'Menu' }).click();
  const installApp = alice.locator('#sheet').getByRole('button', { name: 'Install app' });
  await installApp.click();
  expect(await alice.evaluate(() => (window as { prompted?: number }).prompted)).toBe(1);
  await alice.getByRole('button', { name: 'Menu' }).click();
  await expect(installApp).toBeHidden();
  await alice.getByRole('button', { name: 'Close' }).click();
  await alice.reload();
  await expect(alice.locator('body[data-ready="true"]')).toHaveCount(1);
  await alice.getByRole('button', { name: 'Menu' }).click();
  await expect(installApp).toBeVisible();
  await alice.evaluate(() => dispatchEvent(new Event('appinstalled')));
  await expect(installApp).toBeHidden();

  // On an Android phone that offers installing, the invitation's button opens the browser's own dialog, once.
  await grandma.reload();
  await expect(grandma.locator('body[data-ready="true"]')).toHaveCount(1);
  await invitation(grandma).getByRole('button', { name: 'Add to home screen' }).click();
  await expect(invitation(grandma)).toHaveCount(0);
  expect(await grandma.evaluate(() => (window as { prompted?: number }).prompted)).toBe(1);
  await grandma.reload();
  await expect(grandma.locator('body[data-ready="true"]')).toHaveCount(1);
  await expect(invitation(grandma)).toHaveCount(0);

  await phone.close();
  owner = admin;
});

test("a visitor's welcome page shows Full house and its welcome text", { tag: '@instance' }, async ({ browser }) => {
  // Runs after the test above, which finished setup on this instance.
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(baseUrl);
  await expect(page).toHaveURL(`${baseUrl}/`);
  await expect(page.locator('.hk-app')).toHaveText('Full house');
  await expect(page.getByText('Someone lives here. To come in, open the invite link you received.')).toBeVisible();
  await context.close();
});

/** Calls the admin API from the first test's admin page, with its step-up. */
function adminJson<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (!owner) throw new Error('the first test did not finish setup');
  return owner.evaluate(
    async ([m, p, b]) => {
      const headers = {
        'X-HK-Stepup': sessionStorage.getItem('hk.stepup')!,
        'X-HK-Admin-Page': document.querySelector('meta[name="hk-admin-page"]')!.getAttribute('content')!,
        'Content-Type': 'application/json',
      };
      const res = await fetch(`/api/admin${p}`, { method: m, headers, body: b === undefined ? undefined : JSON.stringify(b) });
      if (!res.ok) throw new Error(`${m} ${p}: ${res.status}`);
      return (await res.json()) as unknown;
    },
    [method, path, body] as const,
  ) as Promise<T>;
}

type Phone = { page: Page; personId: string };

/**
 * A new person who joined on an Android phone, with Full house's 3D view drawing and the service
 * worker controlling the page. `background(true)` hides the page the way a phone does when another
 * app comes to the front (Playwright's pages never become hidden by themselves). `draws` counts the
 * draw calls of the 3D view; `offscreen` counts binds of a framebuffer other than the screen, which in
 * Full house is only its shadow pass (drawn when the house or the light changes, not every frame).
 */
async function joinOnPhone(browser: Browser, name: string): Promise<Phone> {
  const { person } = await adminJson<{ person: { id: string } }>('POST', '/people', { name });
  const { url } = await adminJson<{ url: string }>('POST', `/people/${person.id}/invites`, {});
  const context = await browser.newContext({ ...devices['Pixel 7'] });
  await context.addInitScript(() => {
    let hidden = false;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    const page = window as { background?: (on: boolean) => void; draws?: number; offscreen?: number };
    page.background = (on) => {
      hidden = on;
      document.dispatchEvent(new Event('visibilitychange'));
    };
    page.draws = 0;
    page.offscreen = 0;
    const gl = WebGL2RenderingContext.prototype;
    const { bindFramebuffer, drawArrays, drawElements } = gl;
    gl.drawArrays = function (...args) {
      page.draws!++;
      return drawArrays.apply(this, args);
    };
    gl.drawElements = function (...args) {
      page.draws!++;
      return drawElements.apply(this, args);
    };
    gl.bindFramebuffer = function (target, framebuffer) {
      if (framebuffer) page.offscreen!++;
      return bindFramebuffer.call(this, target, framebuffer);
    };
  });
  const page = await context.newPage();
  await page.goto(url);
  await page.getByRole('button', { name: 'Join' }).click();
  await expect(page.locator('body[data-ready="true"]')).toHaveCount(1);
  await page.waitForFunction(async () => (await navigator.serviceWorker.ready).active?.state === 'activated' && navigator.serviceWorker.controller !== null);
  await expect(page.locator('body.ready'), 'the 3D view needs WebGL in the test browser').toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator('body.flat')).toHaveCount(0);
  return { page, personId: person.id };
}

const background = (page: Page, on: boolean) => page.evaluate((value) => (window as { background?: (on: boolean) => void }).background!(value), on);
const counts = (page: Page) => page.evaluate(() => ({ draws: (window as { draws?: number }).draws ?? 0, offscreen: (window as { offscreen?: number }).offscreen ?? 0 }));

/**
 * Checks that the house is drawn again, shadows included, after `before`. Draw calls alone would also
 * come from the redraw that the panel's resize causes; a new shadow pass comes only from the restore.
 */
async function expectRedrawn(page: Page, before: { draws: number; offscreen: number }): Promise<void> {
  await expect.poll(async () => {
    const now = await counts(page);
    return now.draws > before.draws && now.offscreen > before.offscreen;
  }).toBe(true);
}

/** Takes the 3D view's context away, as a phone does after a long background or under memory pressure. */
async function loseContext(page: Page): Promise<void> {
  await page.evaluate(() => {
    const gl = document.querySelector<HTMLCanvasElement>('#scene')!.getContext('webgl2')!;
    const lose = gl.getExtension('WEBGL_lose_context')!;
    (window as { lose?: WEBGL_lose_context }).lose = lose;
    lose.loseContext();
  });
  await expect(page.locator('body.flat')).toHaveCount(1);
}

const restoreContext = (page: Page) => page.evaluate(() => (window as { lose?: WEBGL_lose_context }).lose!.restoreContext());

/** Marks the document, so a reload (which would start again from an empty sky) shows. */
const markDocument = (page: Page) => page.evaluate(() => ((window as { sameDocument?: boolean }).sameDocument = true));
const sameDocument = (page: Page) => page.evaluate(() => (window as { sameDocument?: boolean }).sameDocument === true);

/**
 * Holds every `/api/me` of the context. `release()` lets the held ones and every later one through;
 * `drop()` fails the held ones, as a dead connection does, and lets later ones through. None is left hanging.
 */
async function holdMe(context: BrowserContext): Promise<{ release: () => Promise<void>; drop: () => Promise<void> }> {
  let hold = true;
  const held: Route[] = [];
  await context.route('**/api/me', (route) => (hold ? void held.push(route) : route.continue()));
  return {
    release: async () => {
      hold = false;
      for (const route of held.splice(0)) await route.continue();
    },
    drop: async () => {
      hold = false;
      for (const route of held.splice(0)) await route.abort('connectionreset');
    },
  };
}

test('on a phone, a lost 3D view shows the list and comes back without a reload, and a server that stays silent is said so', { tag: '@instance' }, async ({ browser }) => {
  test.setTimeout(120_000);
  const { page } = await joinOnPhone(browser, 'Carol');
  await markDocument(page);

  await background(page, true);
  await loseContext(page);
  await background(page, false);
  await expect(houseWindow(page, 'You, light on')).toBeVisible();
  await expect(page.locator('#panel h2')).toBeVisible();

  let before = await counts(page);
  await restoreContext(page);
  await expect(page.locator('body.flat')).toHaveCount(0);
  await expectRedrawn(page, before);

  // Given back while still in the background: drawn again once the page is shown.
  await background(page, true);
  await loseContext(page);
  await restoreContext(page);
  await expect(page.locator('body.flat')).toHaveCount(0);
  before = await counts(page);
  await background(page, false);
  await expectRedrawn(page, before);
  expect(await sameDocument(page)).toBe(true);

  // A phone that just woke up may get no answer for a long while: the page says so instead of showing only the sky.
  const unreachable = page.getByText('The house can’t be reached. Check your connection.');
  let me = await holdMe(page.context());
  await page.reload();
  await expect(unreachable).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  // An answer that comes after all still opens the house.
  await me.release();
  await expect(page.locator('body[data-ready="true"]')).toHaveCount(1);
  await expect(houseWindow(page, 'You, light on')).toHaveCount(1);
  await expect(unreachable).toHaveCount(0);
  await page.context().unrouteAll();

  // Or the request fails after all, and the person tries again once the connection is back.
  me = await holdMe(page.context());
  await page.reload();
  await expect(unreachable).toBeVisible({ timeout: 15_000 });
  await me.drop();
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('body[data-ready="true"]')).toHaveCount(1);
  await expect(houseWindow(page, 'You, light on')).toHaveCount(1);
  await page.context().unrouteAll();
  await page.context().close();
});

/**
 * Where a revoked device ends: the first refused request shows the no-access screen, which stays
 * (the live connection's later attempts, refused as signed out, don't send it on), and the next
 * load is the welcome page.
 */
async function expectNoAccessThenWelcome(page: Page): Promise<void> {
  const noAccess = page.locator('[data-hk-no-access]');
  await expect(noAccess).toHaveCount(1, { timeout: 15_000 });
  await page.waitForTimeout(2_500);
  await expect(noAccess).toHaveCount(1);
  // Until the clearing is done the service worker can still answer the reload with the cached app page.
  await expect.poll(() => page.evaluate(async () => (await caches.keys()).includes('hk-pages'))).toBe(false);
  await page.reload();
  await expect(page).toHaveURL(`${baseUrl}/`);
  await expect(page.getByText('Someone lives here. To come in, open the invite link you received.')).toBeVisible();
}

test('on a phone, a device revoked while the app is in the background shows the no-access screen, then the welcome page', { tag: '@instance' }, async ({ browser }) => {
  test.setTimeout(150_000);
  const revoke = (personId: string) => adminJson('POST', `/people/${personId}/sessions/revoke`, {});

  // The 3D context lost in the background and given back after the revoke.
  const restored = await joinOnPhone(browser, 'Dave');
  await background(restored.page, true);
  await loseContext(restored.page);
  await revoke(restored.personId);
  await restoreContext(restored.page);
  await background(restored.page, false);
  await expectNoAccessThenWelcome(restored.page);
  await restored.page.context().close();

  // Lost in the background and never given back, as Chrome on Android may do.
  const lost = await joinOnPhone(browser, 'Frank');
  await background(lost.page, true);
  await loseContext(lost.page);
  await revoke(lost.personId);
  await background(lost.page, false);
  await expectNoAccessThenWelcome(lost.page);
  await lost.page.context().close();

  const plain = await joinOnPhone(browser, 'Erin');
  await background(plain.page, true);
  await revoke(plain.personId);
  await background(plain.page, false);
  await expectNoAccessThenWelcome(plain.page);
  await plain.page.context().close();
});

test('on a phone, a role given while the menu is open shows the question form there without a reload', { tag: '@instance' }, async ({ browser }) => {
  const { page, personId } = await joinOnPhone(browser, 'Gwen');
  await page.getByRole('button', { name: 'Menu' }).click();
  const ask = page.locator('#sheet').getByLabel('Ask today’s question');
  await expect(page.locator('#sheet').getByRole('heading', { name: 'Everyone' })).toBeVisible();
  await expect(ask).toHaveCount(0);
  await page.evaluate(() => ((window as { notReloaded?: boolean }).notReloaded = true));
  const { role } = await adminJson<{ role: { id: string } }>('POST', '/roles', { name: 'Askers', permissions: ['house.ask'] });
  await adminJson('PUT', `/people/${personId}/roles`, { roleIds: [role.id] });
  await expect(ask).toBeVisible({ timeout: 5_000 });
  expect(await page.evaluate(() => (window as { notReloaded?: boolean }).notReloaded)).toBe(true);
  await page.context().close();
});
