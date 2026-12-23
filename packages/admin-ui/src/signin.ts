// Served as /_hk/signin.js: signs the admin in with a passkey on /admin/ when the device has no admin session.
import { browserSupportsWebAuthn, startAuthentication } from '@simplewebauthn/browser';
import { clearDeviceData } from '../../client/src/clear.js';

const root = document.getElementById('hk-signin');
const button = document.getElementById('hk-signin-button') as HTMLButtonElement | null;
const status = document.getElementById('hk-signin-status');

function message(name: string): string {
  return root?.dataset[name] ?? '';
}

function show(text: string | null): void {
  if (!status) return;
  status.textContent = text ?? '';
  status.hidden = !text;
}

type Result<T> = { ok: true; data: T } | { ok: false; code: string; reason?: string };

async function post<T>(path: string, body: unknown): Promise<Result<T>> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; reason?: string };
  return res.ok ? { ok: true, data: data as T } : { ok: false, code: data.error ?? 'http_error', reason: data.reason };
}

function failure(result: { code: string; reason?: string }): string {
  if (result.reason === 'expired') return message('msgExpired');
  if (result.reason === 'passkey_refused') return message('msgRefused');
  return message('msgError');
}

function fail(text: string): false {
  show(text);
  return false;
}

/** Signs in; true once the page is reloading into the admin section. */
async function signIn(): Promise<boolean> {
  if (!browserSupportsWebAuthn()) return fail(message('msgUnsupported'));
  const started = await post<{ challengeId: string; options: Parameters<typeof startAuthentication>[0]['optionsJSON'] }>('/api/hk/signin/options', {});
  if (!started.ok) return fail(failure(started));
  show(message('msgWorking'));
  let response;
  try {
    response = await startAuthentication({ optionsJSON: started.data.options });
  } catch (err) {
    // Browsers report "no passkey for this site" exactly like a cancel, so one text covers both.
    const name = (err as { name?: unknown; cause?: { name?: unknown } } | null)?.cause?.name ?? (err as { name?: unknown } | null)?.name;
    return fail(name === 'NotAllowedError' || name === 'AbortError' ? message('msgCancelled') : message('msgError'));
  }
  const done = await post<Record<string, never>>('/api/hk/signin/verify', { challengeId: started.data.challengeId, response });
  if (!done.ok) return fail(failure(done));
  // The device may have been signed in as someone else, whose apps' data must not stay readable.
  await clearDeviceData();
  location.reload();
  return true;
}

button?.addEventListener('click', () => {
  button.disabled = true;
  show(null);
  signIn()
    .catch(() => fail(message('msgError')))
    .then((reloading) => {
      if (!reloading) button.disabled = false;
    });
});
