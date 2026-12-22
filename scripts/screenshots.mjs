// Takes the images in docs/images from a fresh instance of the starter, with its app Full house and
// example people (Alice, Bob and Grandma), so they can be taken again after a change to the interface.
//
//   npm run screenshots -- [<starter folder>]
//
// The starter defaults to HOUSEKEY_STARTER, then to ../housekey-starter. Its files as they are on
// disk (tracked and untracked, without what .gitignore leaves out) are copied to the system's
// temporary folder and installed there with this repository's packages, built and packed here and
// served by the same loopback registry as `npm run test:starter`. The copy's Node server then runs
// on a free port with an empty database and PUBLIC_ORIGIN=https://family.example; the browser
// reaches it through request routing, so invite links read as they would on a real address. The
// script goes through the setup with a virtual passkey, adds the people through the admin API, lets
// them join and photographs the pages, with the browser's clock fixed in the evening so the sky
// looks the same every run. The images are written as WebP; the composites (hero, setup, admin on
// a phone, pairing) are drawn on an HTML page in the same browser. If it fails, the
// copy is kept and its folder printed.
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium, devices } from '@playwright/test';
import { caretAllows, run, startRegistry } from './test-starter.mjs';

const ROOT = join(import.meta.dirname, '..');
const OUT = join(ROOT, 'docs/images');
const ORIGIN = 'https://family.example';
const SETUP_CODE = 'K7PQ-M2XD-9RWA-4TCE';
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
// Desktop pages are kept at one image pixel per CSS pixel (scale: 'css'); the setup cards at two.
const DESKTOP = { viewport: { width: 1200, height: 760 }, deviceScaleFactor: 2 };
const IPHONE = { ...devices['iPhone 13'], deviceScaleFactor: 2 };
// Full house draws its sky by the hour of the viewer's clock: today at 18:30 UTC is dusk in London, with the lights on.
const EVENING = new Date(`${new Date().toISOString().slice(0, 10)}T18:30:00Z`);
// Headless Chromium has no GPU; without SwiftShader the app shows its plain list instead of the house.
const WEBGL = ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'];

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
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

function stop(child) {
  if (child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGTERM');
}

/** The starter's files as they are on disk, so a change that isn't committed yet is in the images too. */
function copyStarter(folder, target) {
  if (!existsSync(join(folder, 'package.json'))) throw new Error(`no starter in ${folder}: pass the folder of a starter checkout, or set HOUSEKEY_STARTER`);
  const listed = spawnSync('git', ['-C', folder, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' });
  if (listed.status !== 0) throw new Error(`git ls-files failed in ${folder}: ${listed.stderr}`);
  for (const file of new Set(listed.stdout.split('\0').filter(Boolean))) {
    if (!existsSync(join(folder, file))) continue;
    mkdirSync(dirname(join(target, file)), { recursive: true });
    cpSync(join(folder, file), join(target, file));
  }
}

/** Builds and packs this repository's packages, installs them into the copy from a loopback registry and builds its Node server. */
async function buildInstance(site, work) {
  const packs = join(work, 'packs');
  await run(process.execPath, [join(ROOT, 'scripts/build-packages.mjs')]);
  await run(process.execPath, [join(ROOT, 'scripts/release.mjs'), 'pack', packs]);
  const entries = readFileSync(join(packs, 'publish-order.txt'), 'utf8').trim().split('\n').map((line) => line.split(' '));
  const version = entries[0][2];
  const { readTarGz } = await import(new URL('../packages/create/dist/tar.js', import.meta.url).href);
  const registry = await startRegistry();
  try {
    for (const [file] of entries) {
      const data = readFileSync(join(packs, file));
      registry.add(JSON.parse(readTarGz(data).find((e) => e.path === 'package/package.json').data.toString('utf8')), data);
    }
    const manifest = JSON.parse(readFileSync(join(site, 'package.json'), 'utf8'));
    for (const list of [manifest.dependencies, manifest.devDependencies]) {
      for (const name of Object.keys(list ?? {})) if (name.startsWith('@housekey/') && !caretAllows(list[name], version)) list[name] = `^${version}`;
    }
    writeFileSync(join(site, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(site, '.npmrc'), `@housekey:registry=${registry.url}\n`);
    await run('npm', ['install'], { cwd: site });
  } finally {
    await registry.close();
  }
  await run('npm', ['run', 'build:node'], { cwd: site });
}

function startServer(site, port, database) {
  return spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(site, 'dist/server/server.mjs')], {
    cwd: site,
    env: {
      ...process.env,
      PUBLIC_ORIGIN: ORIGIN,
      HOST: '127.0.0.1',
      TRUSTED_PROXIES: '127.0.0.1',
      PORT: String(port),
      DATABASE_PATH: database,
      LOCALE: 'en',
      SETUP_CODE,
      TIMEZONE: 'Europe/London',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
}

/** Sends a request to the local server as it came, without the headers fetch() would add, and returns the raw answer. */
function forward(port, path, method, headers, body) {
  return new Promise((resolveAnswer, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolveAnswer({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * A browser context that reaches the local server at ORIGIN: every request to it is sent on to the
 * server with the cookies the browser keeps for ORIGIN, and the answer comes back unchanged. Live
 * updates (a WebSocket) are not passed on; the app then loads the house without them.
 */
async function newContext(browser, port, options) {
  const context = await browser.newContext({ ...options, locale: 'en-GB', timezoneId: 'Europe/London', colorScheme: 'light', serviceWorkers: 'block' });
  await context.clock.setFixedTime(EVENING);
  await context.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = { ...(await request.allHeaders()), host: url.host };
    const cookies = await context.cookies(request.url());
    if (cookies.length) headers.cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const res = await forward(port, url.pathname + url.search, request.method(), headers, request.postDataBuffer() ?? undefined);
    const out = {};
    for (const [name, value] of Object.entries(res.headers)) out[name] = Array.isArray(value) ? value.join('\n') : value;
    // Chromium doesn't route the request a fulfilled redirect leads to, so a page follows it instead.
    if (out.location && request.isNavigationRequest()) {
      const to = new URL(out.location, ORIGIN).href;
      const body = `<!doctype html><script>location.replace(${JSON.stringify(to)})</script>`;
      return route.fulfill({ status: 200, headers: { 'content-type': 'text/html', ...(out['set-cookie'] ? { 'set-cookie': out['set-cookie'] } : {}) }, body });
    }
    await route.fulfill({ status: res.status, headers: out, body: res.body });
  });
  return context;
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

/** Calls Full house's module as the person signed in on `page`, the way the app does. */
function house(page, method, path, body) {
  return page.evaluate(
    async ({ method, path, body }) => {
      const res = await fetch(`/api/house${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      if (!res.ok) throw new Error(`${method} /api/house${path}: ${res.status} ${await res.text()}`);
      return res.json();
    },
    { method, path, body },
  );
}

/** Waits until Full house has drawn the 3D house (not the plain list) and its lights have come on. */
async function houseDrawn(page) {
  await page.waitForSelector('body[data-ready="true"]');
  await page.waitForFunction(() => document.body.classList.contains('ready') || document.body.classList.contains('flat'), null, { timeout: 30_000 });
  if (await page.evaluate(() => document.body.classList.contains('flat'))) throw new Error('Full house showed its plain list: WebGL is not available in this Chromium');
  await page.waitForTimeout(6000);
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
  const save = async (name, png, quality) => {
    writeFileSync(join(OUT, `${name}.webp`), Buffer.from(await toWebp(dataUrl(png), quality), 'base64'));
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
figure { margin: 0; display: grid; justify-items: center; align-content: start; gap: 14px; }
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
  for (const [name, png] of shots) if (!name.startsWith('_')) await save(name, png, name === 'join-phone' ? 0.8 : undefined);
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
      { png: shots.get('_app-alice'), caption: '<b>Alice</b>the admin: she has answered, so she reads the others’ answers' },
      { png: shots.get('_app-grandma'), caption: '<b>Grandma</b>simple mode: larger text; she answers first, then reads the others' },
    ]),
    // The sky's gradients cost the most bytes; at this quality they still show no bands.
    0.8,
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

async function photograph(browser, port) {
  const adminContext = await newContext(browser, port, DESKTOP);
  const admin = await adminContext.newPage();
  await withPasskeys(adminContext, admin);
  admin.on('dialog', (d) => void d.accept());

  await admin.setViewportSize({ width: 480, height: 600 });
  await admin.goto(ORIGIN);
  await admin.waitForURL(`${ORIGIN}/setup`);
  await admin.getByLabel('Setup code').fill(SETUP_CODE);
  await admin.getByLabel('Setup code').blur();
  await shoot('_setup-code', admin.locator('main.hk-card'));
  await admin.getByRole('button', { name: 'Continue' }).click();
  await admin.getByLabel('Your name').fill('Alice');
  await admin.getByLabel('Your name').blur();
  await shoot('_setup-passkey', admin.locator('main.hk-card'));
  await admin.getByRole('button', { name: 'Create passkey' }).click();
  await admin.waitForURL(`${ORIGIN}/admin/`);
  await admin.getByRole('heading', { name: 'People', exact: true }).waitFor();
  await admin.setViewportSize(DESKTOP.viewport);

  // The roles and people of the starter's seed.json: Alice and Bob may ask their own question, Grandma uses simple mode.
  const { roles: existing } = await adminApi(admin, 'GET', '/api/admin/roles');
  const family = existing.find((r) => r.name === 'family')?.id ?? (await adminApi(admin, 'POST', '/api/admin/roles', { name: 'family', permissions: ['house.ask'] })).role.id;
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
  await person('Grandma', [], { simpleMode: true });
  const bobInvite = (await adminApi(admin, 'POST', `/api/admin/people/${bobId}/invites`, {})).url;

  // Until the first round of jobs Full house counts days in UTC; near midnight in London that would
  // put the answers on another day than the one the app shows.
  const london = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
  const deadline = Date.now() + 90_000;
  while ((await house(admin, 'GET', '')).day !== london()) {
    if (Date.now() > deadline) throw new Error('Full house did not take over the time zone Europe/London');
    await admin.waitForTimeout(1000);
  }

  // Alice's light comes on first; she asks today's question and answers it. A question of her own
  // keeps the answers fitting, whatever the day's question would have been.
  await house(admin, 'POST', '/hello', { locale: 'en' });
  await house(admin, 'PUT', '/window', { thing: 'plant', light: 'peach' });
  const { day } = await house(admin, 'PUT', '/question', { text: 'What made you smile today?' });
  await house(admin, 'PUT', '/answer', { text: 'Bob trying to fix the bike with a spoon', day });

  // Grandma's page, with the invite link the admin sends her.
  await admin.goto(`${ORIGIN}/admin/`);
  await admin.getByRole('link', { name: 'Grandma' }).first().click();
  await admin.getByRole('heading', { name: 'Grandma', level: 1 }).waitFor();
  await admin.getByRole('navigation', { name: /sections$/ }).getByRole('link', { name: /^Devices/ }).click();
  const inviteSection = admin.locator('section.panel').filter({ has: admin.getByRole('heading', { name: 'Invite link', exact: true }) });
  await inviteSection.getByRole('button', { name: 'Create invite link' }).click();
  const grandmaInvite = await admin.getByTestId('invite-url').inputValue();
  if (!grandmaInvite.startsWith(`${ORIGIN}/`)) throw new Error(`the invite link is ${grandmaInvite}, not on ${ORIGIN}`);
  await admin.setViewportSize({ width: 1200, height: 910 });
  await admin.evaluate(() => window.scrollTo(0, 0));
  await shoot('admin-person-desktop', admin, { scale: 'css' });
  await admin.setViewportSize(PHONE.viewport);
  await admin.evaluate(() => window.scrollTo(0, 0));
  await shoot('_admin-person-phone', admin);

  // Grandma opens her invite on her phone; her light comes on.
  const grandmaPhone = await newContext(browser, port, PHONE);
  const grandma = await grandmaPhone.newPage();
  await grandma.goto(grandmaInvite);
  await grandma.getByRole('button', { name: 'Join' }).waitFor();
  await grandma.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
  await shoot('join-phone', grandma);
  await grandma.getByRole('button', { name: 'Join' }).click();
  await grandma.waitForSelector('body[data-ready="true"]');
  await house(grandma, 'PUT', '/window', { thing: 'cat', light: 'rose' });

  // Bob on an iPhone: he joins in Safari and answers; Safari shows a pairing code, the installed app asks for it.
  const safari = await newContext(browser, port, IPHONE);
  const bob = await safari.newPage();
  await bob.goto(bobInvite);
  await bob.getByRole('button', { name: 'Join' }).click();
  await bob.waitForSelector('body[data-ready="true"]');
  await house(bob, 'PUT', '/window', { thing: 'guitar', light: 'sky' });
  await house(bob, 'PUT', '/answer', { text: 'The cat asleep in my guitar case', day });
  await bob.reload();
  await bob.waitForSelector('body[data-ready="true"]');
  await bob.getByRole('button', { name: 'Menu' }).click();
  await bob.getByRole('button', { name: 'Show a pairing code' }).click();
  await bob.waitForSelector('[data-hk-pairing]', { state: 'attached' });
  await bob.waitForTimeout(500);
  await shoot('_pairing-code', bob);
  const installedContext = await newContext(browser, port, IPHONE);
  const installed = await installedContext.newPage();
  await installed.goto(ORIGIN);
  // Chromium can't emulate standalone display mode, so the page is switched the way its CSS does it there.
  await installed.evaluate(() => {
    document.querySelector('.hk-pair').classList.add('hk-pair-shown');
    document.querySelector('.hk-browser-only').classList.add('hk-hidden');
  });
  await installed.locator('#hk-pair-code').waitFor({ state: 'visible' });
  await shoot('_pairing-installed', installed);

  // Grandma's house, now that Bob is in too: his answer waits until she gives hers.
  await grandma.reload();
  await houseDrawn(grandma);
  await shoot('_app-grandma', grandma);

  // Alice's app, on a phone that shares the admin's sign-in.
  const alicePhone = await newContext(browser, port, PHONE);
  await alicePhone.addCookies(await adminContext.cookies());
  const alice = await alicePhone.newPage();
  await alice.goto(ORIGIN);
  await houseDrawn(alice);
  await shoot('_app-alice', alice);

  // Only the admin's menu has Make it yours: prompts to copy into an AI coding tool. The image is only
  // that part of the menu, so it stays readable at the narrow width the READMEs show it at. A taller
  // phone shows more of it; if it still doesn't fit, the image ends cleanly after the last whole card.
  await alice.setViewportSize({ width: PHONE.viewport.width, height: 1000 });
  await alice.getByRole('button', { name: 'Menu' }).click();
  const prompts = alice.locator('section.prompts');
  await prompts.getByText('Another building', { exact: true }).click();
  await prompts.evaluate((section) => section.scrollIntoView({ block: 'start' }));
  await alice.waitForTimeout(300);
  const sheet = await alice.locator('#sheet').boundingBox();
  const section = await prompts.boundingBox();
  const limit = sheet.y + sheet.height;
  const cardEnds = (await prompts.locator('details').evaluateAll((cards) => cards.map((c) => c.getBoundingClientRect().bottom))).filter((end) => end <= limit);
  if (cardEnds.length < 2) throw new Error('Make it yours shows less than two prompts');
  const bottom = section.y + section.height + 20 <= limit ? section.y + section.height + 20 : Math.max(...cardEnds) + 1;
  await shoot('make-it-yours', alice, { clip: { x: sheet.x, y: section.y + 1, width: sheet.width, height: bottom - section.y - 1 } });

  // The people list, now that everyone has joined.
  await admin.getByRole('link', { name: 'People' }).first().click();
  await admin.getByRole('heading', { name: 'People', exact: true }).waitFor();
  await admin.getByRole('link', { name: /^Grandma/ }).first().waitFor();
  await shoot('_admin-people-phone', admin);

  const text = await Promise.all([admin, alice, grandma, bob, installed].map((p) => p.evaluate(() => document.documentElement.outerHTML)));
  if (text.some((html) => /localhost|127\.0\.0\.1/.test(html))) throw new Error('a page shows a local address');
}

async function main() {
  const starter = resolve(process.argv[2] ?? process.env.HOUSEKEY_STARTER ?? join(ROOT, '../housekey-starter'));
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'housekey-screenshots-')));
  let done = false;
  try {
    const site = join(work, 'site');
    console.log(`screenshots: Full house from ${starter}, built in ${work}`);
    copyStarter(starter, site);
    await buildInstance(site, work);
    mkdirSync(OUT, { recursive: true });
    const port = await freePort();
    const server = startServer(site, port, join(work, 'housekey.db'));
    const browser = await chromium.launch({ args: WEBGL });
    try {
      await waitFor(`http://127.0.0.1:${port}/_hk/hk.css`);
      await photograph(browser, port);
      await writeImages(browser);
      done = true;
    } finally {
      await browser.close();
      stop(server);
    }
  } finally {
    if (done) rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    else console.log(`screenshots: the copy is kept in ${work}`);
  }
}

await main();
