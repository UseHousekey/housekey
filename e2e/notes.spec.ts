import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { devices, expect, test, type Page } from '@playwright/test';
import { executeSql, querySql } from './server';

const baseUrl = () => process.env.HK_E2E_BASE_URL!;
const inviteFor = (name: string) => (JSON.parse(process.env.HK_E2E_LINKS!) as Record<string, string>)[name]!;

async function joinNotes(page: Page, name: string): Promise<void> {
  await page.goto(inviteFor(name));
  await page.getByRole('button', { name: 'Join' }).click();
  await expect(page).toHaveURL(`${baseUrl()}/apps/notes/`);
  await expect(page.locator('body[data-ready="true"]')).toHaveCount(1);
  await expect(page.locator('#who')).toHaveText(`Signed in as ${name}`);
}

const notes = (page: Page) => page.locator('ul.notes li.note');

async function screenshot(page: Page, file: string): Promise<void> {
  const dir = process.env.HK_E2E_SCREENSHOT_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.setViewportSize({ width: 390, height: 760 });
  await page.screenshot({ path: join(dir, file), fullPage: true });
}

test('a person with notes.write creates, edits and deletes a note', async ({ page }) => {
  page.on('dialog', (dialog) => void dialog.accept());
  await joinNotes(page, 'Nina');
  await expect(page.getByText('No notes yet.')).toBeVisible();

  await page.getByLabel('New note').fill('Buy milk\nand bread');
  await page.getByRole('button', { name: 'Add note' }).click();
  await expect(notes(page)).toHaveCount(1);
  await expect(notes(page).locator('.body')).toHaveText('Buy milk\nand bread');
  await expect(page.getByLabel('New note')).toHaveValue('');

  await notes(page).getByRole('button', { name: 'Edit' }).click();
  await notes(page).getByLabel('Note').fill('Buy oat milk');
  await notes(page).getByRole('button', { name: 'Save' }).click();
  await expect(notes(page).locator('.body')).toHaveText('Buy oat milk');

  await page.reload();
  await expect(notes(page).locator('.body')).toHaveText('Buy oat milk');

  await notes(page).getByRole('button', { name: 'Delete' }).click();
  await expect(notes(page)).toHaveCount(0);
  await expect(page.getByText('No notes yet.')).toBeVisible();
});

test('a note body with HTML shows as text', async ({ page }) => {
  await joinNotes(page, 'Wendy');
  const html = '<img src=x onerror="window.injected=1"><b>bold</b>';
  await page.getByLabel('New note').fill(html);
  await page.getByRole('button', { name: 'Add note' }).click();
  const note = notes(page).filter({ hasText: 'bold' });
  await expect(note.locator('.body')).toHaveText(html);
  await expect(note.locator('img, b')).toHaveCount(0);
  expect(await page.evaluate(() => (window as { injected?: number }).injected)).toBeUndefined();
  await page.getByLabel('New note').fill('Pick up Grandma at 3');
  await screenshot(page, 'notes-writer-phone.png');
});

test('a person with only notes.read sees no edit UI and gets 403 from the API', async ({ page }) => {
  const [rita] = querySql<{ id: string }>("SELECT id FROM hk_person WHERE name = 'Rita'");
  executeSql(`INSERT INTO notes_note (id, person_id, body, created_at, updated_at) VALUES ('e2e-rita-1', '${rita!.id}', 'Doctor on Tuesday', 1, 1)`);

  await joinNotes(page, 'Rita');
  await expect(notes(page).locator('.body')).toHaveText('Doctor on Tuesday');
  await expect(page.getByText('You can read your notes here')).toBeVisible();
  await expect(page.locator('form#new-note')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Edit|Delete|Add note/ })).toHaveCount(0);

  const attempts = await page.evaluate(async () => {
    const headers = { 'Content-Type': 'application/json' };
    const create = await fetch('/api/notes', { method: 'POST', headers, body: JSON.stringify({ body: 'x' }) });
    const remove = await fetch('/api/notes/e2e-rita-1', { method: 'DELETE' });
    return [create.status, (await create.json()).error, remove.status];
  });
  expect(attempts).toEqual([403, 'forbidden', 403]);
  await page.reload();
  await expect(notes(page).locator('.body')).toHaveText('Doctor on Tuesday');
  await screenshot(page, 'notes-reader-phone.png');
});

test('on an iPhone the notes app shows a pairing code, which signs in the installed app as the same person', async ({ browser }) => {
  const safari = await browser.newContext({ ...devices['iPhone 13'] });
  const page = await safari.newPage();
  await joinNotes(page, 'Pia');
  // The code is shown in a closed shadow root, so it is read from the response the button causes.
  const created = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/me/pair-code'));
  await page.getByRole('button', { name: 'Show a pairing code' }).click();
  const { code } = (await (await created).json()) as { code: string };
  expect(code).toMatch(/^[0-9]{8}$/);

  const installed = await browser.newContext({ ...devices['iPhone 13'] });
  const app = await installed.newPage();
  await app.goto(`${baseUrl()}/`);
  // The code form is only visible in standalone display mode, which Playwright can't emulate.
  await app.evaluate((value) => {
    const form = document.querySelector<HTMLFormElement>('form[action="/pair"]')!;
    form.querySelector('input')!.value = value;
    form.requestSubmit();
  }, code);
  await expect(app).toHaveURL(`${baseUrl()}/apps/notes/`);
  await expect(app.locator('#who')).toHaveText('Signed in as Pia');
  await installed.close();
  await safari.close();
});

test("a note added on one device shows on the same person's other device without a reload, and not for anyone else", async ({ browser }) => {
  const frames = new Map<Page, string[]>();
  const watch = (page: Page) => {
    frames.set(page, []);
    page.on('websocket', (ws) => ws.on('framereceived', (frame) => frames.get(page)!.push(String(frame.payload))));
    return page;
  };
  const subscribed = (page: Page) => expect.poll(() => frames.get(page)!.some((f) => f.includes('"reset":true'))).toBe(true);

  const laptop = await browser.newContext();
  const one = watch(await laptop.newPage());
  await joinNotes(one, 'Lena');
  // The code is shown in a closed shadow root, so it is created here the way the button does.
  const code = await one.evaluate(async () => ((await (await fetch('/api/me/pair-code', { method: 'POST' })).json()) as { code: string }).code);

  // An iPad, whose installed app has its own sign-in and so gets the pairing form.
  const tablet = await browser.newContext({ userAgent: devices['iPad Mini'].userAgent });
  const two = watch(await tablet.newPage());
  await two.goto(`${baseUrl()}/`);
  await two.evaluate((value) => {
    const form = document.querySelector<HTMLFormElement>('form[action="/pair"]')!;
    form.querySelector('input')!.value = value;
    form.requestSubmit();
  }, code);
  await expect(two).toHaveURL(`${baseUrl()}/apps/notes/`);
  await expect(two.locator('#who')).toHaveText('Signed in as Lena');

  const elsewhere = await browser.newContext();
  const other = watch(await elsewhere.newPage());
  await joinNotes(other, 'Otto');

  await Promise.all([one, two, other].map(subscribed));
  await two.evaluate(() => ((window as { unchanged?: boolean }).unchanged = true));

  await one.getByLabel('New note').fill('Live from the laptop');
  await one.getByRole('button', { name: 'Add note' }).click();
  await expect(notes(two).locator('.body')).toHaveText(['Live from the laptop']);
  expect(await two.evaluate(() => (window as { unchanged?: boolean }).unchanged)).toBe(true);

  await notes(two).getByRole('button', { name: 'Edit' }).click();
  await notes(two).getByLabel('Note').fill('Edited on the tablet');
  await notes(two).getByRole('button', { name: 'Save' }).click();
  await expect(notes(one).locator('.body')).toHaveText(['Edited on the tablet']);

  // The tablet's frame for its own edit can arrive after the laptop shows it.
  await expect.poll(() => frames.get(two)!.filter((f) => f.includes('"data"')).length).toBeGreaterThanOrEqual(2);
  await expect(notes(other)).toHaveCount(0);
  expect(frames.get(other)!.filter((f) => f.includes('"data"'))).toEqual([]);
  await Promise.all([laptop.close(), tablet.close(), elsewhere.close()]);
});
