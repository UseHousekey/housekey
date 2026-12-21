// Served as /_hk/setup.js: drives the first-run setup page (code → name → passkey).
import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser';
import { STEPUP_STORAGE_KEY } from '@housekey/core/shared';
import { describeDevice } from './device';

const root = document.getElementById('hk-setup');
const codeForm = document.getElementById('hk-setup-code') as HTMLFormElement | null;
const nameForm = document.getElementById('hk-setup-name') as HTMLFormElement | null;
const status = document.getElementById('hk-setup-status');

/** The household's time zone as this browser knows it; daily jobs run by it. */
function browserTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

function message(name: string, params: Record<string, string> = {}): string {
  const template = root?.dataset[name] ?? '';
  return template.replace(/\{(\w+)\}/g, (m, key: string) => params[key] ?? m);
}

function show(text: string | null): void {
  if (!status) return;
  status.textContent = text ?? '';
  status.hidden = !text;
}

async function post<T>(path: string, body: unknown): Promise<{ ok: true; data: T } | { ok: false; status: number; code: string }> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  return res.ok ? { ok: true, data: data as T } : { ok: false, status: res.status, code: data.error ?? 'http_error' };
}

function failure(result: { status: number; code: string }): string {
  if (result.code === 'rate_limited') return message('msgRateLimited');
  if (result.code === 'forbidden') return message('msgInvalid');
  if (result.code === 'not_found') {
    location.assign('/');
    return '';
  }
  return message('msgError');
}

let code = '';
let recovering = false;

codeForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  show(null);
  if (!browserSupportsWebAuthn()) {
    show(message('msgUnsupported'));
    return;
  }
  code = (codeForm.elements.namedItem('code') as HTMLInputElement).value;
  const result = await post<{ recovery: boolean; adminName: string | null }>('/api/setup/check', { code }).catch(() => null);
  if (!result) return show(message('msgError'));
  if (!result.ok) return show(failure(result));
  recovering = result.data.adminName !== null;
  codeForm.hidden = true;
  nameForm!.hidden = false;
  if (recovering) {
    const note = document.getElementById('hk-setup-recovering')!;
    note.textContent = message('msgRecovering', { name: result.data.adminName! });
    note.hidden = false;
    document.getElementById('hk-setup-name-field')!.hidden = true;
  } else {
    (nameForm!.elements.namedItem('name') as HTMLInputElement).required = true;
    (nameForm!.elements.namedItem('name') as HTMLInputElement).focus();
  }
});

nameForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = nameForm.querySelector('button')!;
  button.disabled = true;
  show(null);
  try {
    const name = (nameForm.elements.namedItem('name') as HTMLInputElement).value;
    const options = await post<{ challengeId: string; options: Parameters<typeof startRegistration>[0]['optionsJSON'] }>('/api/setup/options', { code, name });
    if (!options.ok) return show(options.code === 'invalid_body' ? message('msgName') : failure(options));
    show(message('msgWorking'));
    let response;
    try {
      response = await startRegistration({ optionsJSON: options.data.options });
    } catch {
      return show(message('msgFailed'));
    }
    const done = await post<{ stepupToken: string }>('/api/setup/complete', {
      code,
      name,
      challengeId: options.data.challengeId,
      response,
      passkeyName: describeDevice(navigator.userAgent) ?? 'Passkey',
      timeZone: browserTimeZone(),
    });
    if (!done.ok) return show(done.code === 'invalid_body' ? message('msgFailed') : failure(done));
    try {
      sessionStorage.setItem(STEPUP_STORAGE_KEY, done.data.stepupToken);
    } catch {
      // The admin section then asks for a passkey confirmation first.
    }
    location.assign('/admin/');
  } catch {
    show(message('msgError'));
  } finally {
    button.disabled = false;
  }
});
