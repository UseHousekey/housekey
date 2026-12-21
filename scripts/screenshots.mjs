// Takes the images in docs/images from a fresh local instance with example people (Alice, Bob and
// Grandma), so they can be taken again after a change to the interface.
//
//   npm run screenshots              (builds first)
//   node scripts/screenshots.mjs     (uses the current build in dist/)
//
// It starts the Node server on a free port with an empty database in dist/screenshots, goes through
// the setup with a virtual passkey, adds the people through the admin API, lets them join and then
// photographs the pages. The images are written as WebP; the composites (hero, pairing) are drawn
// on an HTML page in the same browser.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, devices } from '@playwright/test';

const ROOT = join(import.meta.dirname, '..');
const OUT = join(ROOT, 'docs/images');
const STATE = join(ROOT, 'dist/screenshots');
const DATABASE = join(STATE, 'housekey.db');
const SETUP_CODE = 'K7PQ-M2XD-9RWA-4TCE';
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
// Desktop pages are kept at one image pixel per CSS pixel (scale: 'css'); the setup cards at two.
const DESKTOP = { viewport: { width: 1200, height: 760 }, deviceScaleFactor: 2 };
const IPHONE = { ...devices['iPhone 13'], deviceScaleFactor: 2 };
// A fixed time for the notes, so their dates don't change with every run.
const NOW = new Date('2026-12-14T10:30:00Z');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, 'localhost', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(url) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`the server did not start at ${url}`);
}

function startServer(port) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'dist/server/server.mjs')], {
    cwd: ROOT,
    env: { ...process.env, HOUSEKEY_INSECURE_LOCAL: '1', PUBLIC_ORIGIN: '', PORT: String(port), DATABASE_PATH: DATABASE, LOCALE: 'en', SETUP_CODE, TIMEZONE: 'Europe/London' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return child;
}

function stop(child) {
  if (child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGTERM');
}

function sql(statement, ...params) {
  const db = new DatabaseSync(DATABASE, { timeout: 10_000 });
  try {
    db.prepare(statement).run(...params);
  } finally {
    db.close();
  }
}

async function newContext(browser, options) {
  return browser.newContext({ ...options, locale: 'en-GB', timezoneId: 'Europe/London', colorScheme: 'light' });
}

async function withPasskeys(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
}

/** Calls the admin API from the admin page, with the headers the admin section itself sends. */
function adminApi(page, method, path, body) {
  return page.evaluate(
    async ({ method, path, body }) => {
      const headers = {
        'X-HK-Stepup': sessionStorage.getItem('hk.stepup'),
        'X-HK-Admin-Page': document.querySelector('meta[name="hk-admin-page"]').getAttribute('content'),
        'Content-Type': 'application/json',
      };
      const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
      return res.json();
    },
    { method, path, body },
  );
}

/** Takes a PNG of the page (or one element) and keeps it for encoding. */
const shots = new Map();
async function shoot(name, target, options = {}) {
  await target.evaluate(() => document.fonts.ready);
  shots.set(name, await target.screenshot({ animations: 'disabled', caret: 'hide', ...options }));
}

/** Encodes the kept PNGs as WebP in a browser page, and draws the composites there too. */
async function writeImages(browser) {
  const context = await browser.newContext({ deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.setContent('<!doctype html><body style="margin:0">');
  const dataUrl = (png) => `data:image/png;base64,${png.toString('base64')}`;
  const toWebp = (url, quality = 0.9) =>
    page.evaluate(
      async ({ url, quality }) => {
        const img = new Image();
        img.src = url;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        canvas.getContext('2d').drawImage(img, 0, 0);
        return canvas.toDataURL('image/webp', quality).split(',')[1];
      },
      { url, quality },
    );
  const save = async (name, png) => {
    writeFileSync(join(OUT, `${name}.webp`), Buffer.from(await toWebp(dataUrl(png)), 'base64'));
    console.log(`docs/images/${name}.webp`);
  };

  /**
   * Screens side by side on a light background, each with a caption, at twice the CSS size: in a
   * phone frame, or as a plain card for desktop pages.
   */
  const composite = async (items, { phone = true, width = 300 } = {}) => {
    const frames = items
      .map(
        ({ png, caption }) => `<figure>
<div class="${phone ? 'phone' : 'card'}"><img src="${dataUrl(png)}" alt=""></div>
<figcaption>${caption}</figcaption>
</figure>`,
      )
      .join('');
    const view = await browser.newContext({ deviceScaleFactor: 2, viewport: { width: 1200, height: 900 } });
    const p = await view.newPage();
    await p.setContent(`<!doctype html><html><head><style>
body { margin: 0; font: 15px/1.4 system-ui, 'Segoe UI', sans-serif; color: #292524; }
#c { display: inline-flex; gap: 40px; padding: 32px 40px 28px; background: #f4efe6; }
figure { margin: 0; display: grid; justify-items: center; gap: 14px; }
.phone { width: ${width}px; padding: 10px; border-radius: 42px; background: #1c1917; box-shadow: 0 10px 30px rgb(0 0 0 / 0.18); }
.phone img { display: block; width: ${width}px; border-radius: 32px; }
.card { border-radius: 12px; overflow: hidden; box-shadow: 0 6px 24px rgb(0 0 0 / 0.14); }
.card img { display: block; width: ${width}px; }
figcaption { max-width: ${width}px; text-align: center; }
figcaption b { display: block; font-size: 17px; }
</style></head><body><div id="c">${frames}</div></body></html>`);
    await p.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
    const png = await p.locator('#c').screenshot();
    await view.close();
    return png;
  };

  // Names starting with an underscore are only parts of a composite.
  for (const [name, png] of shots) if (!name.startsWith('_')) await save(name, png);
  await save(
    'setup',
    await composite(
      [
        { png: shots.get('_setup-code'), caption: '<b>1. The setup code</b>chosen when you deployed, or printed in the log' },
        { png: shots.get('_setup-passkey'), caption: '<b>2. A passkey</b>on your phone or computer: no password' },
      ],
      { phone: false, width: 360 },
    ),
  );
  await save(
    'hero',
    await composite([
      { png: shots.get('_app-alice'), caption: '<b>Alice</b>family role, admin: writes notes and manages the household' },
      { png: shots.get('_app-grandma'), caption: '<b>Grandma</b>reader role, simple mode: larger text, only her notes' },
    ]),
  );
  await save(
    'admin-phone',
    await composite([
      { png: shots.get('_admin-people-phone'), caption: '<b>People</b>with their roles and devices' },
      { png: shots.get('_admin-person-phone'), caption: '<b>A person</b>an invite link for Grandma' },
    ]),
  );
  await save(
    'pairing',
    await composite([
      { png: shots.get('_pairing-code'), caption: '<b>1. In Safari</b>Bob taps <i>Show a pairing code</i>' },
      { png: shots.get('_pairing-installed'), caption: '<b>2. In the installed app</b>he types the code once' },
    ]),
  );
}

async function main() {
  rmSync(STATE, { recursive: true, force: true });
  mkdirSync(STATE, { recursive: true });
  mkdirSync(OUT, { recursive: true });
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const server = startServer(port);
  const browser = await chromium.launch();
  try {
    await waitFor(`${base}/_hk/hk.css`);

    const adminContext = await newContext(browser, DESKTOP);
    const admin = await adminContext.newPage();
    await withPasskeys(adminContext, admin);
    admin.on('dialog', (d) => void d.accept());

    await admin.setViewportSize({ width: 480, height: 600 });
    await admin.goto(base);
    await admin.waitForURL(`${base}/setup`);
    await admin.getByLabel('Setup code').fill(SETUP_CODE);
    await admin.getByLabel('Setup code').blur();
    await shoot('_setup-code', admin.locator('main.hk-card'));
    await admin.getByRole('button', { name: 'Continue' }).click();
    await admin.getByLabel('Your name').fill('Alice');
    await admin.getByLabel('Your name').blur();
    await shoot('_setup-passkey', admin.locator('main.hk-card'));
    await admin.getByRole('button', { name: 'Create passkey' }).click();
    await admin.waitForURL(`${base}/admin/`);
    await admin.getByRole('heading', { name: 'People', exact: true }).waitFor();
    await admin.setViewportSize(DESKTOP.viewport);

    const { roles: existing } = await adminApi(admin, 'GET', '/api/admin/roles');
    const role = async (name, permissions) =>
      existing.find((r) => r.name === name)?.id ?? (await adminApi(admin, 'POST', '/api/admin/roles', { name, permissions })).role.id;
    const family = await role('family', ['notes.read', 'notes.write']);
    const readers = await role('readers', ['notes.read']);
    const aliceId = (await adminApi(admin, 'GET', '/api/admin/state')).admin.id;
    const aliceRoles = (await adminApi(admin, 'GET', `/api/admin/people/${aliceId}`)).roleIds ?? [];
    await adminApi(admin, 'PUT', `/api/admin/people/${aliceId}/roles`, { roleIds: [...new Set([...aliceRoles, family])] });
    const person = async (name, roleIds, settings) => {
      const { person } = await adminApi(admin, 'POST', '/api/admin/people', { name });
      await adminApi(admin, 'PUT', `/api/admin/people/${person.id}/roles`, { roleIds });
      if (settings) await adminApi(admin, 'PATCH', `/api/admin/people/${person.id}`, { settings });
      return person.id;
    };
    const bobId = await person('Bob', [family]);
    const grandmaId = await person('Grandma', [readers], { simpleMode: true });
    const bobInvite = (await adminApi(admin, 'POST', `/api/admin/people/${bobId}/invites`, {})).url;

    // Notes, written as their owners would; Grandma only reads, so hers come straight from the database.
    const note = (personId, body, minutesAgo) => {
      const at = NOW.getTime() - minutesAgo * 60_000;
      sql('INSERT INTO notes_note (id, person_id, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', `${personId}-${minutesAgo}`, personId, body, at, at);
    };
    note(aliceId, 'Book the holiday cottage before Friday', 50);
    note(aliceId, 'Piano lesson moved to Thursday 4 pm', 180);
    note(aliceId, 'Wi-Fi for guests is on the fridge', 1500);
    note(bobId, 'Put the bins out on Tuesday', 30);
    note(grandmaId, 'Doctor on Tuesday at 10:30. Bob will drive.', 40);
    note(grandmaId, 'Lunch with Alice on Sunday', 300);

    // Grandma's page, with the invite link the admin sends her.
    await admin.goto(`${base}/admin/`);
    await admin.getByRole('link', { name: 'Grandma' }).first().click();
    await admin.getByRole('heading', { name: 'Grandma', level: 1 }).waitFor();
    const inviteSection = admin.locator('section.panel').filter({ has: admin.getByRole('heading', { name: 'Invite link', exact: true }) });
    await inviteSection.getByRole('button', { name: 'Create invite link' }).click();
    const grandmaInvite = await admin.getByTestId('invite-url').inputValue();
    await admin.setViewportSize({ width: 1200, height: 910 });
    await admin.evaluate(() => window.scrollTo(0, 0));
    await shoot('admin-person-desktop', admin, { scale: 'css' });
    await admin.setViewportSize(PHONE.viewport);
    await admin.evaluate(() => window.scrollTo(0, 0));
    await shoot('_admin-person-phone', admin);

    // Grandma opens her invite on her phone.
    const grandmaPhone = await newContext(browser, PHONE);
    const grandma = await grandmaPhone.newPage();
    await grandma.goto(grandmaInvite);
    await grandma.getByRole('button', { name: 'Join' }).waitFor();
    await shoot('join-phone', grandma);
    await grandma.getByRole('button', { name: 'Join' }).click();
    await grandma.waitForSelector('body[data-ready="true"]');
    await grandma.locator('.note').first().waitFor();
    await shoot('_app-grandma', grandma);

    // Bob on an iPhone: Safari shows a pairing code, the installed app asks for it.
    const safari = await newContext(browser, IPHONE);
    const bob = await safari.newPage();
    await bob.goto(bobInvite);
    await bob.getByRole('button', { name: 'Join' }).click();
    await bob.waitForSelector('body[data-ready="true"]');
    await bob.getByRole('button', { name: 'Show a pairing code' }).click();
    await bob.waitForTimeout(500);
    await shoot('_pairing-code', bob);
    const installedContext = await newContext(browser, IPHONE);
    const installed = await installedContext.newPage();
    await installed.goto(base);
    // Chromium can't emulate standalone display mode, so the page is switched the way its CSS does it there.
    await installed.evaluate(() => {
      document.querySelector('.hk-pair').classList.add('hk-pair-shown');
      document.querySelector('.hk-browser-only').classList.add('hk-hidden');
    });
    await installed.locator('#hk-pair-code').waitFor({ state: 'visible' });
    await shoot('_pairing-installed', installed);

    // Alice's app, on a phone that shares the admin's sign-in.
    const alicePhone = await newContext(browser, PHONE);
    await alicePhone.addCookies(await adminContext.cookies());
    const alice = await alicePhone.newPage();
    await alice.goto(base);
    await alice.waitForSelector('body[data-ready="true"]');
    await alice.locator('.note').first().waitFor();
    await shoot('_app-alice', alice);

    // The people list, now that everyone has joined.
    await admin.getByRole('link', { name: 'People' }).first().click();
    await admin.getByRole('heading', { name: 'People', exact: true }).waitFor();
    await shoot('_admin-people-phone', admin);

    await writeImages(browser);
  } finally {
    await browser.close();
    stop(server);
  }
}

await main();
