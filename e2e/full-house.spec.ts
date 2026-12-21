import { rmSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import { devices, expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { freePort, INSTANCE, ONE_APP_PERSIST_DIR, querySql, startServer, stopProcessTree, waitForServer } from './server';

// The starter's own app, Full house, on an owner's instance from an empty database. This repository
// has no copy of that app, so these tests run only against an instance (npm run test:starter). They
// assert the starter app's markup (nav#windows, #toast, the menu): change them with the starter's app.
test.skip(!INSTANCE, 'needs an instance made from the starter (npm run test:starter)');
test.describe.configure({ mode: 'serial' });

let server: ChildProcess | null = null;
let baseUrl = '';

test.beforeAll(async () => {
  test.setTimeout(120_000);
  rmSync(ONE_APP_PERSIST_DIR, { recursive: true, force: true });
  const port = await freePort();
  baseUrl = `http://localhost:${port}`;
  server = await startServer(port, ONE_APP_PERSIST_DIR, { oneApp: true, inspector: true });
  await waitForServer(baseUrl);
});

test.afterAll(() => {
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

async function addPerson(admin: Page, name: string): Promise<void> {
  await admin.getByRole('link', { name: 'People' }).click();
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
  await admin.getByText('Advanced', { exact: true }).click();
  const settings = section(admin, 'Settings (JSON)');
  await settings.getByLabel('Settings (JSON)').fill('{"simpleMode": true}');
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(settings.getByText('Saved.')).toBeVisible();
  await section(admin, 'Invite link').getByRole('button', { name: 'Create invite link' }).click();
  const invite = await admin.getByTestId('invite-url').inputValue();

  // A name that would run a script if it were rendered as HTML: it must show as plain text.
  const odd = '<img src=x onerror=window.injected=1>';
  await addPerson(admin, odd);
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

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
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
  await expect(houseWindow(alice, `${odd}, light on`)).toHaveCount(1);
  await alice.getByRole('button', { name: 'Menu' }).click();
  await expect(alice.locator('#sheet .people').getByRole('button', { name: odd, exact: true })).toBeVisible();
  await alice.getByRole('button', { name: 'Close' }).click();
  for (const page of [alice, iphone]) expect(await page.evaluate(() => (window as { injected?: number }).injected)).toBeUndefined();
  await iphone.getByRole('button', { name: 'Menu' }).click();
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

  // View-as is read-only: opening the app as Bob does not light his window.
  await admin.reload();
  const confirm = admin.getByRole('button', { name: 'Confirm with passkey' });
  // After the reload the admin page can take a while on a busy wrangler dev.
  await expect(admin.getByRole('heading', { name: 'Bob', level: 1 }).or(confirm)).toBeVisible({ timeout: 30_000 });
  if (await confirm.isVisible()) await confirm.click();
  await expect(admin.getByRole('heading', { name: 'Bob', level: 1 })).toBeVisible();
  await section(admin, 'View as Bob').getByRole('button', { name: 'View as Bob' }).click();
  const viewAsTab = adminContext.waitForEvent('page');
  await section(admin, 'View as Bob').getByRole('link', { name: "Open Bob's app" }).click();
  const viewing = await viewAsTab;
  await expect(viewing.locator('[data-hk-view-as]')).toHaveCount(1);
  await expect(viewing.locator('body[data-ready="true"]')).toHaveCount(1);
  const bob = await viewing.evaluate(async () => ((await (await fetch('/api/house')).json()) as { people: { name: string; lit: boolean }[] }).people.find((p) => p.name === 'Bob'));
  expect(bob?.lit).toBe(false);
  await viewing.close();
  await section(admin, 'View as Bob').getByRole('button', { name: 'Stop viewing' }).click();
  await expect(admin.getByText('Viewing the app as Bob.')).toHaveCount(0);

  await alice.reload();
  await expect(alice.locator('body[data-ready="true"]')).toHaveCount(1);
  await expect(houseWindow(alice, 'Grandma, light on')).toHaveCount(1);
  await expect(houseWindow(alice, 'Bob, still dark')).toHaveCount(1);

  await phone.close();
  await adminContext.close();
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
