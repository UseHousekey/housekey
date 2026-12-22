import { webcrypto } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { decryptPush } from '@housekey/testing';

const baseUrl = () => process.env.HK_E2E_BASE_URL!;
const inviteFor = (name: string) => (JSON.parse(process.env.HK_E2E_LINKS!) as Record<string, string>)[name]!;

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

interface CapturedPush {
  endpoint: string;
  headers: Record<string, string>;
  body: string;
}

interface ShownNotification {
  title: string;
  body: string;
  tag: string;
  icon: string;
  data: { url?: string } | null;
}

/**
 * Headless Chromium can't reach a real push service, so the page gets a subscription whose keys the
 * test holds: the endpoint is on a real push service host (the instance's allowlist is the
 * production one) and the test build's stand-in captures what the instance sends there.
 */
async function fakeSubscription(page: Page, endpoint: string, keys: { p256dh: string; auth: string }): Promise<void> {
  await page.addInitScript(
    ({ endpoint, keys }) => {
      const stored = () => localStorage.getItem('e2e.push-key');
      const subscription = () => {
        const key = stored();
        if (!key) return null;
        return {
          endpoint,
          options: { applicationServerKey: Uint8Array.from(atob(key), (c) => c.charCodeAt(0)).buffer, userVisibleOnly: true },
          unsubscribe: async () => {
            localStorage.removeItem('e2e.push-key');
            return true;
          },
          toJSON: () => ({ endpoint, keys }),
        };
      };
      PushManager.prototype.getSubscription = async function () {
        return subscription() as unknown as PushSubscription;
      };
      PushManager.prototype.subscribe = async function (options?: PushSubscriptionOptionsInit) {
        const key = new Uint8Array(options!.applicationServerKey as ArrayBuffer);
        localStorage.setItem('e2e.push-key', btoa(String.fromCharCode(...key)));
        return subscription() as unknown as PushSubscription;
      };
    },
    { endpoint, keys },
  );
}

// The headless shell refuses every notification; the full browser in headless mode shows them.
test.use({ channel: 'chromium' });

test('a module notification reaches the service worker, which shows it', async ({ browser }) => {
  const context = await browser.newContext({ permissions: ['notifications'] });
  const page = await context.newPage();
  const pair = (await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const keys = {
    privateKey: pair.privateKey,
    p256dh: base64url(new Uint8Array(await webcrypto.subtle.exportKey('raw', pair.publicKey))),
    auth: base64url(webcrypto.getRandomValues(new Uint8Array(16))),
  };
  const endpoint = `https://fcm.googleapis.com/fcm/send/e2e-${Date.now()}`;
  await fakeSubscription(page, endpoint, keys);

  await page.goto(inviteFor('Petra'));
  await page.getByRole('button', { name: 'Join' }).click();
  await expect(page).toHaveURL(`${baseUrl()}/apps/notes/`);
  await expect(page.locator('body[data-ready="true"]')).toHaveCount(1);

  const state = await page.evaluate(async () => {
    const url = '/_hk/client.js';
    const client = (await import(url)) as { push: { enable(): Promise<string>; state(): Promise<string> } };
    return [await client.push.enable(), await client.push.state()];
  });
  expect(state).toEqual(['on', 'on']);

  const sent = await page.evaluate(async () => {
    const res = await fetch('/api/probe/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Front door', body: 'Open for 10 minutes', url: '/apps/notes/?from=push', tag: 'front-door' }),
    });
    return res.json();
  });
  expect(sent).toEqual({ sent: 1, dropped: 0 });

  const { pushes } = (await page.evaluate(async () => (await fetch('/api/probe/pushes')).json())) as { pushes: CapturedPush[] };
  const push = pushes.filter((p) => p.endpoint === endpoint).at(-1)!;
  expect(push.headers).toMatchObject({ 'content-encoding': 'aes128gcm', urgency: 'normal', topic: 'front-door' });
  expect(push.headers.authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/);
  const plaintext = await decryptPush(new Uint8Array(Buffer.from(push.body, 'base64')), keys);
  expect(JSON.parse(plaintext)).toEqual({ title: 'Front door', body: 'Open for 10 minutes', url: '/apps/notes/?from=push', tag: 'front-door', icon: '/apps/notes/icon-512.png' });

  const cdp = await context.newCDPSession(page);
  const registrations: { registrationId: string; scopeURL: string; isDeleted: boolean }[] = [];
  const versions: { registrationId: string; status: string; runningStatus: string }[] = [];
  cdp.on('ServiceWorker.workerRegistrationUpdated', (event: { registrations: typeof registrations }) => registrations.push(...event.registrations));
  cdp.on('ServiceWorker.workerVersionUpdated', (event: { versions: typeof versions }) => versions.push(...event.versions));
  await cdp.send('ServiceWorker.enable');
  await expect.poll(() => registrations.find((r) => r.scopeURL === `${baseUrl()}/` && !r.isDeleted)).toBeTruthy();
  const registrationId = registrations.find((r) => r.scopeURL === `${baseUrl()}/` && !r.isDeleted)!.registrationId;
  // A push delivered before the worker is activated and running can be dropped without a trace.
  await cdp.send('ServiceWorker.startWorker', { scopeURL: `${baseUrl()}/` });
  await expect
    .poll(() => versions.filter((v) => v.registrationId === registrationId).at(-1), { timeout: 15_000 })
    .toMatchObject({ status: 'activated', runningStatus: 'running' });
  const shown = () =>
    page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return (await registration.getNotifications()).map((n) => ({ title: n.title, body: n.body, tag: n.tag, icon: n.icon, data: n.data as { url?: string } | null }));
    });

  await cdp.send('ServiceWorker.deliverPushMessage', { origin: baseUrl(), registrationId, data: plaintext });
  await expect.poll(shown, { timeout: 15_000 }).toEqual([
    { title: 'Front door', body: 'Open for 10 minutes', tag: 'front-door', icon: `${baseUrl()}/apps/notes/icon-512.png`, data: { url: `${baseUrl()}/apps/notes/?from=push` } },
  ] satisfies ShownNotification[]);

  // A newer one with the same tag replaces it; an unreadable one still shows something.
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: baseUrl(), registrationId, data: JSON.stringify({ title: 'Front door closed', body: '', url: 'https://evil.example/', tag: 'front-door' }) });
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: baseUrl(), registrationId, data: 'not json' });
  await expect
    .poll(async () => (await shown()).map((n) => [n.title, n.data?.url]).sort(), { timeout: 15_000 })
    .toEqual([
      ['Front door closed', `${baseUrl()}/`],
      ['New notification', `${baseUrl()}/`],
    ]);

  expect(await page.evaluate(async () => {
    const url = '/_hk/client.js';
    const client = (await import(url)) as { push: { disable(): Promise<string> } };
    return client.push.disable();
  })).toBe('off');
  await context.close();
});
