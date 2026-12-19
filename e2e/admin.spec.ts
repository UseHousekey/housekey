import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { ADMIN_PERSIST_DIR, freePort, querySql, startWrangler, stopProcessTree, waitForServer } from './server';

// This flow starts from an empty database, so it runs against its own wrangler dev instance.
let server: ChildProcess | null = null;
let baseUrl = '';

test.beforeAll(async () => {
  test.setTimeout(120_000);
  rmSync(ADMIN_PERSIST_DIR, { recursive: true, force: true });
  const port = await freePort();
  baseUrl = `http://localhost:${port}`;
  server = startWrangler(port, ADMIN_PERSIST_DIR, await freePort());
  await waitForServer(baseUrl);
});

test.afterAll(() => {
  if (server) stopProcessTree(server);
});

async function withPasskeys(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

function section(page: Page, heading: string | RegExp): Locator {
  return page.locator('section.panel').filter({ has: page.getByRole('heading', { name: heading, exact: typeof heading === 'string' }) });
}

async function newPhoneContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
}

test('fresh install: setup, admin, invite, join, view-as and revoke', async ({ browser }) => {
  test.setTimeout(120_000);
  const adminContext = await browser.newContext();
  const admin = await adminContext.newPage();
  await withPasskeys(adminContext, admin);
  admin.on('dialog', (dialog) => void dialog.accept());

  await admin.goto(baseUrl);
  await expect(admin).toHaveURL(`${baseUrl}/setup`);
  await expect(admin.getByRole('heading', { name: 'Set up Housekey' })).toBeVisible();
  const code = querySql<{ generated_code: string }>('SELECT generated_code FROM hk_setup', ADMIN_PERSIST_DIR)[0]!.generated_code;
  expect(code).toMatch(/^[0-9A-Z]{12}$/);

  await admin.getByLabel('Setup code').fill('WRONG-CODE-0000');
  await admin.getByRole('button', { name: 'Continue' }).click();
  await expect(admin.locator('#hk-setup-status')).toHaveText('That setup code is not right.');
  await admin.getByLabel('Setup code').fill(code.toLowerCase().match(/.{4}/g)!.join('-'));
  await admin.getByRole('button', { name: 'Continue' }).click();
  await admin.getByLabel('Your name').fill('Alice');
  await admin.getByRole('button', { name: 'Create passkey' }).click();

  await expect(admin).toHaveURL(`${baseUrl}/admin/`);
  await expect(admin.getByRole('heading', { name: 'People', exact: true })).toBeVisible();
  await expect(admin.getByText('Signed in as Alice')).toBeVisible();

  // A reload keeps the tab's step-up; a fresh tab (no token) confirms with the passkey again.
  await admin.reload();
  await expect(admin.getByRole('heading', { name: 'People', exact: true })).toBeVisible();
  await admin.evaluate(() => sessionStorage.clear());
  await admin.reload();
  await admin.getByRole('button', { name: 'Confirm with passkey' }).click();
  await expect(admin.getByRole('heading', { name: 'People', exact: true })).toBeVisible();

  // An app document removes the token from the tab: give the admin an app and open it in the same tab.
  const own = await admin.evaluate(async () => {
    const headers = {
      'X-HK-Stepup': sessionStorage.getItem('hk.stepup')!,
      'X-HK-Admin-Page': document.querySelector('meta[name="hk-admin-page"]')!.getAttribute('content')!,
      'Content-Type': 'application/json',
    };
    const state = (await (await fetch('/api/admin/state', { headers })).json()) as { admin: { id: string } };
    await fetch(`/api/admin/people/${state.admin.id}`, { method: 'PATCH', headers, body: JSON.stringify({ appId: 'hello' }) });
    return state.admin.id;
  });
  expect(own).toBeTruthy();
  await admin.goto(baseUrl);
  await expect(admin.locator('#greeting')).toHaveText('Hello Alice');
  expect(await admin.evaluate(() => sessionStorage.getItem('hk.stepup'))).toBeNull();
  await admin.goto(`${baseUrl}/admin/`);
  await admin.getByRole('button', { name: 'Confirm with passkey' }).click();
  await expect(admin.getByRole('heading', { name: 'People', exact: true })).toBeVisible();

  await admin.getByRole('link', { name: 'Roles' }).click();
  const create = section(admin, 'Create role');
  await create.getByLabel('Role name').fill('family');
  await create.getByRole('checkbox', { name: 'notes.read' }).check();
  await create.getByRole('button', { name: 'Create role' }).click();
  await expect(section(admin, 'family')).toBeVisible();

  await admin.getByRole('link', { name: 'People' }).click();
  await section(admin, 'Add a person').getByLabel('Name').fill('Grandma');
  await section(admin, 'Add a person').getByRole('button', { name: 'Create' }).click();
  await expect(admin.getByRole('heading', { name: 'Grandma', level: 1 })).toBeVisible();
  const personUrl = admin.url();

  const app = section(admin, 'App');
  await app.getByLabel('App').selectOption('hello');
  await expect(app.getByText('This app expects permissions Grandma does not have: notes.read.')).toBeVisible();
  await app.getByRole('button', { name: 'Save' }).click();
  await expect(app.getByText('Saved.')).toBeVisible();
  const roles = section(admin, 'Roles');
  await roles.getByRole('checkbox', { name: /family/ }).check();
  await roles.getByRole('button', { name: 'Save' }).click();
  await expect(roles.getByText('Effective permissions: notes.read')).toBeVisible();

  await section(admin, 'Invite link').getByRole('button', { name: 'Create invite link' }).click();
  const invite = await admin.getByTestId('invite-url').inputValue();
  expect(invite).toMatch(new RegExp(`^${baseUrl}/join/[A-Za-z0-9_-]{43}$`));

  const phone = await newPhoneContext(browser);
  const grandma = await phone.newPage();
  await grandma.goto(invite);
  await expect(grandma.getByRole('heading', { name: 'Hi Grandma' })).toBeVisible();
  await grandma.getByRole('button', { name: 'Join' }).click();
  await expect(grandma).toHaveURL(`${baseUrl}/apps/hello/`);
  await expect(grandma.locator('#greeting')).toHaveText('Hello Grandma');

  await admin.reload();
  const devices = section(admin, 'Devices');
  await expect(devices.getByText(/joined with an invite/)).toBeVisible();
  await expect(section(admin, 'Invite link').getByText(/^Used /)).toBeVisible();

  // View-as: started in the admin tab, opened through a real link in a new tab without an opener.
  await section(admin, 'View as Grandma').getByRole('button', { name: 'View as Grandma' }).click();
  const viewAsTab = adminContext.waitForEvent('page');
  await section(admin, 'View as Grandma').getByRole('link', { name: "Open Grandma's app" }).click();
  const viewing = await viewAsTab;
  await expect(viewing.locator('#greeting')).toHaveText('Hello Grandma');
  await expect(viewing.locator('[data-hk-view-as]')).toHaveCount(1);
  await expect(viewing.locator('meta[name="hk-runtime"]')).toHaveAttribute('data-view-as', '1');
  expect(await viewing.evaluate(() => window.opener)).toBeNull();
  expect(await viewing.evaluate(() => sessionStorage.getItem('hk.stepup'))).toBeNull();
  const refused = viewing.waitForResponse((r) => r.url().endsWith('/api/me/pair-code'));
  await viewing.locator('#pair').click();
  const pairResponse = await refused;
  expect(pairResponse.status()).toBe(403);
  expect(await pairResponse.json()).toEqual({ error: 'view_as_read_only' });

  // The viewed tab has the admin's cookie but can't end view-as or sign the admin out.
  const tabAttempts = await viewing.evaluate(async () => {
    const exit = await fetch('/api/me/view-as/exit', { method: 'POST' });
    const signout = await fetch('/api/me/signout', { method: 'POST' });
    return [exit.status, (await exit.json()).error, signout.status, (await signout.json()).error];
  });
  expect(tabAttempts).toEqual([403, 'forbidden', 403, 'view_as_read_only']);

  // The banner lives in a closed shadow root, so its link is clicked by position (right end of the bar).
  const bar = await viewing.evaluate(() => ({
    width: document.documentElement.clientWidth,
    height: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--hk-banner-height')),
  }));
  expect(bar.height).toBeGreaterThan(0);
  await viewing.mouse.click(bar.width - 40, bar.height / 2);
  await expect(viewing).toHaveURL(`${baseUrl}/admin/`);
  // This tab has no step-up of its own; the admin page offers to stop viewing.
  await viewing.getByRole('button', { name: 'Confirm with passkey' }).click();
  await expect(viewing.getByText('You are viewing the app as someone else.')).toBeVisible();
  await viewing.close();

  // The admin tab is still confirmed and stops viewing there.
  await admin.reload();
  await expect(admin.getByText('Viewing the app as Grandma.')).toBeVisible();
  await section(admin, 'View as Grandma').getByRole('button', { name: 'Stop viewing' }).click();
  await expect(admin.getByText('Viewing the app as Grandma.')).toHaveCount(0);
  await expect(admin.getByRole('heading', { name: 'Grandma', level: 1 })).toBeVisible();
  const pairWithoutNonce = await admin.evaluate(async () => {
    const res = await fetch('/api/me/pair-code', { method: 'POST', headers: { 'X-HK-Stepup': sessionStorage.getItem('hk.stepup')! } });
    return { status: res.status, body: await res.json() };
  });
  expect(pairWithoutNonce).toEqual({ status: 403, body: { error: 'stepup_required' } });

  const screenshotDir = process.env.HK_E2E_SCREENSHOT_DIR;
  if (screenshotDir) {
    mkdirSync(screenshotDir, { recursive: true });
    const token = await admin.evaluate(() => sessionStorage.getItem('hk.stepup'));
    const shoot = async (options: Parameters<Browser['newContext']>[0], locale: string | null, shots: [string, string, boolean][]) => {
      const context = await browser.newContext(options);
      await context.addCookies(await adminContext.cookies());
      const page = await context.newPage();
      await page.addInitScript((value) => sessionStorage.setItem('hk.stepup', value!), token);
      if (locale) {
        await page.route('**/api/me', async (route) => {
          const res = await route.fetch();
          await route.fulfill({ response: res, json: { ...(await res.json()), locale } });
        });
      }
      for (const [url, file, fullPage] of shots) {
        await page.goto(url);
        await expect(page.getByText('Grandma').first()).toBeVisible();
        await page.screenshot({ path: join(screenshotDir, file), fullPage });
      }
      await context.close();
    };
    const phoneOptions = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
    await shoot(phoneOptions, null, [
      [personUrl, 'admin-person-phone.png', true],
      [`${baseUrl}/admin/`, 'admin-people-phone.png', false],
    ]);
    await shoot({ viewport: { width: 1280, height: 900 } }, null, [[personUrl, 'admin-person-desktop.png', false]]);
    await shoot(phoneOptions, 'nl', [[personUrl, 'admin-person-phone-nl.png', true]]);
  }

  await section(admin, 'Devices').getByRole('button', { name: 'Sign out all devices' }).click();
  await expect(section(admin, 'Devices').getByText('No signed-in devices.')).toBeVisible();

  // The open app finds out on its next request and shows the framework's no-access screen.
  await grandma.evaluate(async () => {
    const client = (await import('/_hk/client.js' as string)) as { me(opts: { refresh: boolean }): Promise<unknown> };
    await client.me({ refresh: true }).catch(() => undefined);
  });
  await expect(grandma.locator('[data-hk-no-access]')).toHaveCount(1);
  await grandma.reload();
  await expect(grandma.getByRole('heading', { name: 'Welcome' })).toBeVisible();
  const me = await grandma.evaluate(async () => (await fetch('/api/me')).status);
  expect(me).toBe(401);
  // Nobody but the admin sees the admin section.
  const anonymous = await browser.newContext();
  const stranger = await anonymous.newPage();
  expect((await stranger.goto(`${baseUrl}/admin/`))!.status()).toBe(404);
  expect((await stranger.goto(`${baseUrl}/admin/manifest.webmanifest`))!.status()).toBe(200);
  expect((await stranger.goto(`${baseUrl}/admin/icon-192.png`))!.status()).toBe(200);

  await Promise.all([adminContext.close(), phone.close(), anonymous.close()]);
});
