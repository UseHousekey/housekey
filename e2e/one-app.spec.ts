import { rmSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { freePort, ONE_APP_PERSIST_DIR, querySql, startServer, stopProcessTree, waitForServer } from './server';

// An instance with only the notes app, from an empty database: nobody is ever assigned an app.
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

function personTab(page: Page, name: string): Locator {
  return page.getByRole('navigation', { name: /sections$/ }).getByRole('link', { name: new RegExp(`^${name}`) });
}

test('one app: setup, admin without app picker, invite, join, manifest and per-person adaptation', async ({ browser }) => {
  test.setTimeout(120_000);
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

  await admin.getByRole('link', { name: 'Roles' }).click();
  await admin.getByRole('link', { name: 'New role' }).click();
  const create = admin.locator('main form');
  await create.getByLabel('Role name').fill('family');
  await create.getByRole('checkbox', { name: 'notes.read' }).check();
  await create.getByRole('checkbox', { name: 'notes.write' }).check();
  await create.getByRole('button', { name: 'Create role' }).click();
  await expect(admin.getByRole('heading', { name: 'family', level: 1 })).toBeVisible();

  await admin.getByRole('navigation', { name: 'Menu' }).getByRole('link', { name: 'People' }).click();
  await admin.getByRole('button', { name: 'Add person' }).click();
  await section(admin, 'Add a person').getByLabel('Name').fill('Grandma');
  await section(admin, 'Add a person').getByRole('button', { name: 'Create' }).click();
  await expect(admin.getByRole('heading', { name: 'Grandma', level: 1 })).toBeVisible();

  // Nothing to choose: no app section or picker; the roles section warns about the app's permissions.
  await personTab(admin, 'Access').click();
  await expect(section(admin, 'App')).toHaveCount(0);
  await expect(admin.getByRole('combobox')).toHaveCount(0);
  const roles = section(admin, 'Roles');
  await expect(roles.getByText('Notes expects permissions Grandma does not have: notes.read.')).toBeVisible();
  await roles.getByRole('checkbox', { name: /family/ }).check();
  await roles.getByRole('button', { name: 'Save' }).click();
  await expect(roles.getByText('Effective permissions: notes.read, notes.write')).toBeVisible();
  await expect(roles.getByText(/expects permissions/)).toHaveCount(0);

  await personTab(admin, 'Advanced').click();
  const settings = section(admin, 'Settings (JSON)');
  await settings.getByLabel('Settings (JSON)').fill('{"simpleMode": true}');
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(settings.getByText('Saved.')).toBeVisible();

  await personTab(admin, 'Devices').click();
  await section(admin, 'Invite link').getByRole('button', { name: 'Create invite link' }).click();
  const invite = await admin.getByTestId('invite-url').inputValue();

  await admin.getByRole('navigation', { name: 'Menu' }).getByRole('link', { name: 'People' }).click();
  const cards = admin.locator('.table');
  await expect(cards.getByText('Grandma')).toBeVisible();
  await expect(cards).not.toContainText('Notes');
  await expect(cards).not.toContainText('No app');

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const grandma = await phone.newPage();
  await grandma.goto(invite);
  await expect(grandma.locator('link[rel="stylesheet"][href="/_hk/theme/notes.css"]')).toHaveCount(1);
  await grandma.getByRole('button', { name: 'Join' }).click();
  await expect(grandma).toHaveURL(`${baseUrl}/apps/notes/`);
  await expect(grandma.locator('body[data-ready="true"]')).toHaveCount(1);
  await expect(grandma.locator('#who')).toHaveText('Signed in as Grandma');

  const manifestHref = await grandma.locator('link[rel="manifest"]').getAttribute('href');
  expect(manifestHref).toMatch(/^\/manifest\/notes\.webmanifest\?v=[0-9a-f]+$/);
  const manifestRes = await grandma.request.get(`${baseUrl}${manifestHref}`);
  expect(manifestRes.headers()['set-cookie']).toBeUndefined();
  const manifest = await manifestRes.json();
  expect(manifest).toMatchObject({ id: '/', start_url: '/', scope: '/', name: 'Notes', theme_color: '#c2410c', background_color: '#fff8e7' });
  expect(manifest.icons.map((i: { purpose: string }) => i.purpose)).toEqual(['any', 'maskable']);
  await expect(grandma.locator('link[rel="manifest"]')).toHaveCount(1);
  await expect(grandma.locator('link[rel="apple-touch-icon"]')).toHaveAttribute('href', '/apps/notes/apple-touch-icon.png');
  expect(await grandma.evaluate(async () => (await (await fetch('/api/me')).json()).app.id)).toBe('notes');

  // Simple mode from her settings: larger text, no dates, no delete or sign-out; no admin tile.
  await expect(grandma.locator('body')).toHaveClass(/\bsimple\b/);
  await grandma.getByLabel('New note').fill('Call Bob');
  await grandma.getByRole('button', { name: 'Add note' }).click();
  const note = grandma.locator('ul.notes li.note');
  await expect(note.locator('.body')).toHaveText('Call Bob');
  await expect(note.getByText(/^Changed /)).toHaveCount(0);
  await expect(note.getByRole('button', { name: 'Edit' })).toBeVisible();
  await expect(grandma.getByRole('button', { name: /Delete|Sign out/ })).toHaveCount(0);
  await expect(grandma.getByRole('link', { name: 'Manage the household' })).toHaveCount(0);

  // The admin gets the same app with the tile only the admin permission shows (and no notes rights).
  await admin.goto(baseUrl);
  await expect(admin).toHaveURL(`${baseUrl}/apps/notes/`);
  await expect(admin.locator('#who')).toHaveText('Signed in as Alice');
  await expect(admin.getByRole('link', { name: 'Manage the household' })).toHaveAttribute('href', '/admin/');
  await expect(admin.getByText('You have no access to notes.')).toBeVisible();
  await expect(admin.locator('body')).not.toHaveClass(/\bsimple\b/);
  await expect(admin.getByRole('button', { name: 'Sign out' })).toBeVisible();

  // The tile is an ordinary navigation into the admin section, which asks for the passkey again.
  await admin.getByRole('link', { name: 'Manage the household' }).click();
  await expect(admin).toHaveURL(`${baseUrl}/admin/`);
  await admin.getByRole('button', { name: 'Confirm with passkey' }).click();
  await expect(admin.getByRole('heading', { name: 'People', exact: true })).toBeVisible();

  await phone.close();
  await adminContext.close();
});

test("a visitor's welcome page shows the only app's name, icon, colours and welcome text", async ({ browser }) => {
  // Runs after the test above, which finished setup on this instance.
  const context = await browser.newContext();
  const page = await context.newPage();
  const response = await page.goto(baseUrl);
  expect(response!.headers()['vary']).toBe('Cookie, User-Agent');
  await expect(page).toHaveURL(`${baseUrl}/`);
  await expect(page.locator('.hk-app')).toHaveText('Notes');
  expect(await page.locator('img.hk-app-icon').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(512);
  await expect(page.getByRole('heading', { name: 'Welcome' })).toBeVisible();
  await expect(page.getByText('Notes for the household. To get access, open the invite link you received.')).toBeVisible();
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(255, 248, 231)');
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex');
  await expect(page.getByLabel('Pairing code')).toBeHidden();
  await context.close();
});
