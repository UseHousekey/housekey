import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { ADMIN_PERSIST_DIR, freePort, PROBE_TOKEN, querySql, startServer, stopProcessTree, waitForServer } from './server';

// This flow starts from an empty database, so it runs against its own server instance.
let server: ChildProcess | null = null;
let baseUrl = '';

test.beforeAll(async () => {
  test.setTimeout(120_000);
  rmSync(ADMIN_PERSIST_DIR, { recursive: true, force: true });
  const port = await freePort();
  baseUrl = `http://localhost:${port}`;
  server = await startServer(port, ADMIN_PERSIST_DIR, { inspector: true });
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

/** A tab of a person's page, such as Devices or Access. */
function personTab(page: Page, name: string): Locator {
  return page.getByRole('navigation', { name: /sections$/ }).getByRole('link', { name: new RegExp(`^${name}`) });
}

async function newPhoneContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
}

test('fresh install: setup, admin, invite, join, view-as, revoke and delete', async ({ browser }) => {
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

  // An installed app has no browser back button: the admin section links back to the app, on a phone too.
  const backToApp = admin.getByRole('link', { name: 'Back to app' });
  await admin.setViewportSize({ width: 390, height: 844 });
  await expect(backToApp).toBeInViewport();
  expect((await backToApp.boundingBox())!.height).toBeGreaterThanOrEqual(40);
  await admin.setViewportSize({ width: 1280, height: 720 });
  await expect(backToApp).toBeInViewport();
  await backToApp.click();
  await expect(admin.locator('#greeting')).toHaveText('Hello Alice');
  await expect(admin).toHaveURL(`${baseUrl}/apps/hello/`);
  await admin.goto(`${baseUrl}/admin/`);
  // The step-up screen offers the way back as well.
  await expect(backToApp).toBeVisible();
  await admin.getByRole('button', { name: 'Confirm with passkey' }).click();
  await expect(admin.getByRole('heading', { name: 'People', exact: true })).toBeVisible();

  // A module whose secret is set answers; one whose secret is missing answers 503, and the admin sees which.
  const statuses = await admin.evaluate(async () => [(await fetch('/api/probe')).status, (await fetch('/api/unconfigured')).status]);
  expect(statuses).toEqual([200, 503]);

  await admin.getByRole('link', { name: 'House settings' }).click();
  const secrets = section(admin, 'Module secrets');
  await expect(secrets.locator('[data-secret="PROBE_TOKEN"] .tag')).toHaveText('set');
  await expect(secrets.locator('[data-secret="UNCONFIGURED_TOKEN"] .tag')).toHaveText('not set');
  expect(await secrets.textContent()).not.toContain(PROBE_TOKEN);
  await admin.getByRole('link', { name: 'Roles' }).click();
  // A route change moves focus to the new heading and updates the title and the current link.
  await expect(admin).toHaveTitle('Roles · Housekey admin');
  await expect(admin.getByRole('link', { name: 'Roles' })).toHaveAttribute('aria-current', 'page');
  await expect(admin.getByRole('heading', { name: 'Roles', level: 1 })).toBeFocused();
  await admin.getByRole('link', { name: 'New role' }).click();
  const create = admin.locator('main form');
  // Module permissions are grouped under their module, with label and description.
  const notesGroup = create.locator('[data-group="notes"]');
  await expect(notesGroup.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await expect(notesGroup.getByRole('checkbox')).toHaveCount(2);
  await expect(notesGroup.getByRole('checkbox', { name: /Read notes/ })).toBeVisible();
  await expect(notesGroup.getByText('Create, edit and delete their own notes.')).toBeVisible();
  await expect(create.locator('[data-group="hk"]').getByRole('checkbox', { name: /admin/ })).toBeVisible();
  // A permission an app expects is offered without a module declaring it; one typed by hand is
  // flagged, and stays listed after unticking it.
  const other = create.locator('[data-group="other"]');
  await expect(other.getByRole('checkbox', { name: /chores\.read/ })).toBeVisible();
  await expect(other.getByText('not declared by a module')).toHaveCount(0);
  await create.getByLabel('Other permission').fill('garden.water');
  await create.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(other.getByText('not declared by a module')).toHaveCount(1);
  await create.getByRole('checkbox', { name: /garden\.water/ }).uncheck();
  await expect(create.getByRole('checkbox', { name: /garden\.water/ })).not.toBeChecked();
  await create.getByLabel('Role name').fill('family');
  await create.getByRole('checkbox', { name: 'notes.read' }).check();
  await create.getByRole('button', { name: 'Create role' }).click();
  await expect(admin.getByRole('heading', { name: 'family', level: 1 })).toBeVisible();
  await admin.getByRole('link', { name: 'Roles', exact: true }).first().click();
  await expect(admin.getByRole('link', { name: /^family/ })).toBeVisible();

  await admin.getByRole('link', { name: 'Activity' }).click();
  await expect(admin.getByText('Alice created the role family')).toBeVisible();

  await admin.getByRole('link', { name: 'People' }).click();
  await admin.getByRole('button', { name: 'Add person' }).click();
  await section(admin, 'Add a person').getByLabel('Name').fill('Grandma');
  await section(admin, 'Add a person').getByRole('button', { name: 'Create' }).click();
  await expect(admin.getByRole('heading', { name: 'Grandma', level: 1 })).toBeVisible();
  const personUrl = admin.url();

  await personTab(admin, 'Access').click();
  const app = section(admin, 'App');
  await app.getByLabel('App').selectOption('hello');
  await expect(app.getByText('Hello (test fixture) expects permissions Grandma does not have: notes.read.')).toBeVisible();
  await app.getByRole('button', { name: 'Save' }).click();
  await expect(app.getByText('Saved.')).toBeVisible();
  const roles = section(admin, 'Roles');
  await roles.getByRole('checkbox', { name: /family/ }).check();
  await roles.getByRole('button', { name: 'Save' }).click();
  await expect(roles.getByText('Effective permissions: notes.read')).toBeVisible();

  await personTab(admin, 'Devices').click();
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
  const head = admin.locator('.person-head');
  await head.getByRole('button', { name: 'View as Grandma' }).click();
  const viewAsTab = adminContext.waitForEvent('page');
  await head.getByRole('link', { name: "Open Grandma's app" }).click();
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
  await head.getByRole('button', { name: 'Stop viewing' }).click();
  await expect(admin.getByText('Viewing the app as Grandma.')).toHaveCount(0);
  await expect(admin.getByRole('heading', { name: 'Grandma', level: 1 })).toBeVisible();
  const pairWithoutNonce = await admin.evaluate(async () => {
    const res = await fetch('/api/me/pair-code', { method: 'POST', headers: { 'X-HK-Stepup': sessionStorage.getItem('hk.stepup')! } });
    return { status: res.status, body: await res.json() };
  });
  expect(pairWithoutNonce).toEqual({ status: 403, body: { error: 'stepup_required' } });

  // The notes example during view-as: Grandma may write notes, but the app shows them read-only.
  const adminJson = <T>(method: string, path: string, body?: unknown) =>
    admin.evaluate(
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
  const grandmaId = decodeURIComponent(personUrl.split('/').pop()!);
  const { roles: roleList } = await adminJson<{ roles: { id: string; name: string }[] }>('GET', '/roles');
  const familyId = roleList.find((r) => r.name === 'family')!.id;
  await adminJson('PATCH', `/roles/${familyId}`, { permissions: ['notes.read', 'notes.write'] });
  await adminJson('PATCH', `/people/${grandmaId}`, { appId: 'notes' });
  await adminJson('POST', '/view-as', { personId: grandmaId });
  const notesTab = await adminContext.newPage();
  await notesTab.setViewportSize({ width: 390, height: 700 });
  await notesTab.goto(baseUrl);
  await expect(notesTab).toHaveURL(`${baseUrl}/apps/notes/`);
  await expect(notesTab.locator('body[data-ready="true"]')).toHaveCount(1);
  await expect(notesTab.getByText('Read-only: Alice is viewing these notes as Grandma.')).toBeVisible();
  await expect(notesTab.locator('form#new-note')).toHaveCount(0);
  await expect(notesTab.getByRole('button', { name: /Add note|Sign out|pairing/ })).toHaveCount(0);
  // The banner pushes the page down and the sticky header stays below it.
  const layout = await notesTab.evaluate(() => ({
    banner: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--hk-banner-height')),
    bodyPadding: parseFloat(getComputedStyle(document.body).paddingTop),
    headerTop: document.querySelector('header')!.getBoundingClientRect().top,
  }));
  expect(layout.banner).toBeGreaterThan(0);
  expect(layout.bodyPadding).toBeGreaterThanOrEqual(layout.banner - 1);
  expect(layout.headerTop).toBeGreaterThanOrEqual(layout.banner - 1);
  if (process.env.HK_E2E_SCREENSHOT_DIR) {
    mkdirSync(process.env.HK_E2E_SCREENSHOT_DIR, { recursive: true });
    await notesTab.screenshot({ path: join(process.env.HK_E2E_SCREENSHOT_DIR, 'notes-view-as-phone.png') });
  }
  await notesTab.close();
  await adminJson('DELETE', '/view-as');
  await adminJson('PATCH', `/people/${grandmaId}`, { appId: 'hello' });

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
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        await expect(page.getByText(/^(Loading|Laden)…$/)).toHaveCount(0);
        await page.screenshot({ path: join(screenshotDir, file), fullPage });
      }
      await context.close();
    };
    const phoneOptions = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
    await shoot(phoneOptions, null, [
      [personUrl, 'admin-person-phone.png', true],
      [`${baseUrl}/admin/`, 'admin-people-phone.png', false],
      [`${baseUrl}/admin/roles`, 'admin-roles-phone.png', true],
      [`${baseUrl}/admin/audit`, 'admin-audit-phone.png', false],
    ]);
    await shoot({ viewport: { width: 1280, height: 900 } }, null, [
      [personUrl, 'admin-person-desktop.png', false],
      [`${baseUrl}/admin/roles`, 'admin-roles-desktop.png', true],
    ]);
    await shoot(phoneOptions, 'nl', [
      [personUrl, 'admin-person-phone-nl.png', true],
      [`${baseUrl}/admin/audit`, 'admin-audit-phone-nl.png', false],
    ]);
  }

  // Someone without a role, with the app open: the role the admin gives them shows within seconds, without a reload.
  const ben = (await adminJson<{ person: { id: string } }>('POST', '/people', { name: 'Ben' })).person.id;
  await adminJson('PATCH', `/people/${ben}`, { appId: 'hello' });
  const benInvite = (await adminJson<{ url: string }>('POST', `/people/${ben}/invites`, {})).url;
  const benPhone = await newPhoneContext(browser);
  const benPage = await benPhone.newPage();
  await benPage.goto(benInvite);
  await benPage.getByRole('button', { name: 'Join' }).click();
  await expect(benPage.locator('#greeting')).toHaveText('Hello Ben');
  await expect(benPage.locator('#permissions')).toHaveText('none');
  await benPage.evaluate(() => ((window as { notReloaded?: boolean }).notReloaded = true));
  await adminJson('PUT', `/people/${ben}/roles`, { roleIds: [familyId] });
  await expect(benPage.locator('#permissions')).toHaveText('notes.read notes.write', { timeout: 5_000 });
  expect(await benPage.evaluate(() => (window as { notReloaded?: boolean }).notReloaded)).toBe(true);
  await benPhone.close();

  await section(admin, 'Devices').getByRole('button', { name: 'Sign out all devices' }).click();
  await expect(section(admin, 'Devices').getByText('No signed-in devices.')).toBeVisible();

  // The open app finds out by itself: its live connection is refused, it asks /api/me again and shows
  // the framework's no-access screen.
  await expect(grandma.locator('[data-hk-no-access]')).toHaveCount(1);
  // It stays there: the live connection's retries, which now go without a cookie, must not send it on to /.
  const revokedUrl = grandma.url();
  await grandma.waitForTimeout(2_500);
  await expect(grandma.locator('[data-hk-no-access]')).toHaveCount(1);
  expect(grandma.url()).toBe(revokedUrl);
  // Until the clearing is done the service worker can still answer the reload with the cached app
  // page, whose boot script then sends the page on to / while the reload waits for it.
  await expect.poll(() => grandma.evaluate(async () => (await caches.keys()).includes('hk-pages'))).toBe(false);
  await grandma.reload();
  await expect(grandma.getByRole('heading', { name: 'Welcome' })).toBeVisible();
  const me = await grandma.evaluate(async () => (await fetch('/api/me')).status);
  expect(me).toBe(401);

  // Deleting is offered only once someone is disabled, and asks for the passkey, then for a confirmation.
  const dialogs: string[] = [];
  admin.on('dialog', (dialog) => dialogs.push(dialog.message()));
  await personTab(admin, 'Overview').click();
  await expect(section(admin, 'Delete Grandma')).toHaveCount(0);
  await section(admin, 'Disable Grandma').getByRole('button', { name: 'Disable Grandma' }).click();
  await expect(admin.getByText('Grandma is disabled.')).toBeVisible();
  await section(admin, 'Delete Grandma').getByRole('button', { name: 'Delete Grandma' }).click();
  await expect(admin).toHaveURL(`${baseUrl}/admin/`);
  await expect(admin.getByRole('heading', { name: 'People', exact: true })).toBeVisible();
  await expect(admin.getByRole('link', { name: /Grandma/ })).toHaveCount(0);
  expect(dialogs).toContain('Delete Grandma for good? This cannot be undone.');
  await admin.getByRole('link', { name: 'Activity' }).click();
  await expect(admin.getByText('Alice deleted a person')).toBeVisible();
  await expect(admin.getByText('Alice added a deleted person')).toBeVisible();
  expect(querySql<{ n: number }>("SELECT count(*) AS n FROM hk_audit WHERE detail LIKE '%Grandma%'", ADMIN_PERSIST_DIR)[0]!.n).toBe(0);
  expect(querySql<{ n: number }>("SELECT count(*) AS n FROM hk_person WHERE name = 'Grandma'", ADMIN_PERSIST_DIR)[0]!.n).toBe(0);

  // Nobody but the admin sees the admin section: others get the passkey sign-in, which a passkey of their own doesn't pass.
  const anonymous = await browser.newContext();
  const stranger = await anonymous.newPage();
  expect((await stranger.goto(`${baseUrl}/admin/`))!.status()).toBe(200);
  await expect(stranger.getByRole('heading', { name: 'Sign in as the admin' })).toBeVisible();
  await expect(stranger.locator('meta[name="hk-admin-page"]')).toHaveCount(0);
  await withPasskeys(anonymous, stranger);
  await stranger.getByRole('button', { name: 'Sign in with your passkey' }).click();
  await expect(stranger.locator('#hk-signin-status')).toHaveText('No passkey was used. Try again, or use the phone or computer that has your passkey.');
  expect(await anonymous.cookies()).toEqual([]);
  expect((await stranger.goto(`${baseUrl}/admin/manifest.webmanifest`))!.status()).toBe(200);
  expect((await stranger.goto(`${baseUrl}/admin/icon-192.png`))!.status()).toBe(200);

  // Signed out on this browser (a new phone, cleared data), the admin signs back in with the passkey at /admin/ …
  await adminContext.clearCookies();
  await admin.evaluate(() => sessionStorage.clear());
  await admin.goto(`${baseUrl}/admin/`);
  await expect(admin.getByText('Use the passkey you confirm admin actions with.', { exact: false })).toBeVisible();
  await admin.getByRole('button', { name: 'Sign in with your passkey' }).click();
  // The new device has no confirmation yet: the admin section asks for it, as on any device.
  await admin.getByRole('button', { name: 'Confirm with passkey' }).click();
  await expect(admin.getByRole('heading', { name: 'People', exact: true })).toBeVisible();
  await expect(admin.getByText('Signed in as Alice')).toBeVisible();
  await admin.getByRole('link', { name: 'Devices', exact: true }).click();
  await expect(admin.getByText(/signed in with a passkey/)).toHaveCount(1);

  // … or by the welcome page's link.
  await adminContext.clearCookies();
  await admin.goto(baseUrl);
  await expect(admin.getByRole('heading', { name: 'Welcome' })).toBeVisible();
  await admin.getByRole('link', { name: 'Admin? Sign in with your passkey' }).click();
  await expect(admin).toHaveURL(`${baseUrl}/admin/`);
  await admin.getByRole('button', { name: 'Sign in with your passkey' }).click();
  await admin.getByRole('button', { name: 'Confirm with passkey' }).click();
  await expect(admin.getByRole('heading', { name: 'People', exact: true })).toBeVisible();
  await admin.getByRole('link', { name: 'Devices', exact: true }).click();
  await expect(admin.getByText(/signed in with a passkey/)).toHaveCount(2);
  await admin.getByRole('link', { name: 'Activity' }).click();
  await expect(admin.getByText('Alice signed in a device with a passkey')).toHaveCount(2);

  await Promise.all([adminContext.close(), phone.close(), anonymous.close()]);
});
