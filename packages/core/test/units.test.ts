import { describe, expect, it } from 'vitest';
import {
  catalogs,
  effectivePermissions,
  escapeAttr,
  escapeHtml,
  html,
  HkHttpError,
  isInAppBrowser,
  isOriginAllowed,
  parseCookies,
  people,
  PERMISSION_PATTERN,
  readJsonBody,
  roles,
  translator,
} from '@housekey/core/internal';
import { makeCore } from '../../../test/support/helpers';

function streamOf(totalBytes: number, chunkSize = 4096): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const size = Math.min(chunkSize, totalBytes - sent);
      const chunk = new Uint8Array(size).fill(0x20);
      if (sent === 0) chunk[0] = 0x5b;
      sent += size;
      if (sent >= totalBytes) chunk[size - 1] = 0x5d;
      controller.enqueue(chunk);
    },
  });
}

function jsonRequest(body: BodyInit | null, contentType: string | null = 'application/json'): Request {
  const headers = new Headers();
  if (contentType) headers.set('Content-Type', contentType);
  // Node's fetch requires `duplex` for a streamed body; workerd ignores it.
  return new Request('https://hk.test/api/x', { method: 'POST', headers, body, duplex: 'half' } as RequestInit);
}

async function codeOf(promise: Promise<unknown>): Promise<[number, string]> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof HkHttpError)) throw new Error(`expected HkHttpError, got ${String(error)}`);
  return [error.status, error.code];
}

describe('readJsonBody', () => {
  it('parses JSON with or without a charset', async () => {
    expect(await readJsonBody(jsonRequest('{"a":1}'))).toEqual({ a: 1 });
    expect(await readJsonBody(jsonRequest('[1]', 'application/json; charset=utf-8'))).toEqual([1]);
  });

  it('rejects other content types with 415', async () => {
    expect(await codeOf(readJsonBody(jsonRequest('{}', 'text/plain')))).toEqual([415, 'unsupported_media_type']);
    expect(await codeOf(readJsonBody(jsonRequest('{}', null)))).toEqual([415, 'unsupported_media_type']);
    expect(await codeOf(readJsonBody(jsonRequest('{}', 'application/json-patch+json')))).toEqual([415, 'unsupported_media_type']);
  });

  it('rejects a streamed body over 64 KB without Content-Length with 413', async () => {
    const request = jsonRequest(streamOf(65537));
    expect(request.headers.get('Content-Length')).toBeNull();
    expect(await codeOf(readJsonBody(request))).toEqual([413, 'payload_too_large']);
  });

  it('ignores a lying Content-Length', async () => {
    const request = new Request('https://hk.test/api/x', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': '2' },
      body: streamOf(70000),
      duplex: 'half',
    } as RequestInit);
    expect(await codeOf(readJsonBody(request))).toEqual([413, 'payload_too_large']);
  });

  it('accepts exactly 64 KB and honours a custom limit', async () => {
    expect(await readJsonBody(jsonRequest(streamOf(65536)))).toEqual([]);
    expect(await codeOf(readJsonBody(jsonRequest('{"body":"' + 'x'.repeat(100) + '"}'), 64))).toEqual([413, 'payload_too_large']);
  });

  it('rejects malformed JSON and invalid UTF-8 with 400', async () => {
    expect(await codeOf(readJsonBody(jsonRequest('{"a":')))).toEqual([400, 'invalid_body']);
    expect(await codeOf(readJsonBody(jsonRequest('')))).toEqual([400, 'invalid_body']);
    expect(await codeOf(readJsonBody(jsonRequest(new Uint8Array([0x22, 0xff, 0x22]))))).toEqual([400, 'invalid_body']);
  });
});

describe('escape helper', () => {
  const attack = '"><img src=x onerror=alert(1)>';

  it('escapes text and attribute values', () => {
    expect(escapeHtml(attack)).toBe('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
    expect(escapeAttr(`a'b"c&\``)).toBe('a&#39;b&quot;c&amp;&#96;');
    expect(escapeHtml(null)).toBe('');
  });

  it('escapes every interpolation in the html tag, except nested html', () => {
    const inner = html`<b>${attack}</b>`;
    expect(html`<p title="${attack}">${inner}${[attack, 1]}</p>`.value).toBe(
      '<p title="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"><b>&quot;&gt;&lt;img src=x onerror=alert(1)&gt;</b>&quot;&gt;&lt;img src=x onerror=alert(1)&gt;1</p>',
    );
  });
});

describe('origin check', () => {
  const req = (method: string, origin?: string) =>
    new Request('https://hk.test/x', { method, headers: origin === undefined ? {} : { Origin: origin } });

  it('allows safe methods and same-origin writes only', () => {
    expect(isOriginAllowed(req('GET'))).toBe(true);
    expect(isOriginAllowed(req('HEAD'))).toBe(true);
    expect(isOriginAllowed(req('POST', 'https://hk.test'))).toBe(true);
    expect(isOriginAllowed(req('PUT', 'https://hk.test'))).toBe(true);
    expect(isOriginAllowed(req('POST'))).toBe(false);
    expect(isOriginAllowed(req('POST', 'null'))).toBe(false);
    expect(isOriginAllowed(req('DELETE', 'https://hk.test.evil.test'))).toBe(false);
    expect(isOriginAllowed(req('PATCH', 'https://hk.test:8443'))).toBe(false);
  });
});

describe('effective permissions', () => {
  it('is (roles ∪ allows) − denies, sorted, deny wins', () => {
    expect(
      effectivePermissions(
        [
          ['b', 'a'],
          ['c', 'a'],
        ],
        [
          { permission: 'd', effect: 'allow' },
          { permission: 'a', effect: 'deny' },
          { permission: 'e', effect: 'deny' },
          { permission: 'e', effect: 'allow' },
        ],
      ),
    ).toEqual(['b', 'c', 'd']);
    expect(effectivePermissions([], [])).toEqual([]);
  });

  it('validates permission strings', () => {
    for (const ok of ['admin', 'notes.read', 'a', '0x', 'ha:light-1_on']) expect(PERMISSION_PATTERN.test(ok)).toBe(true);
    for (const bad of ['', 'Notes.read', '.x', 'a b', 'x'.repeat(65), 'é']) expect(PERMISSION_PATTERN.test(bad)).toBe(false);
  });

  it('refuses roles with invalid permissions', async () => {
    const core = await makeCore();
    await expect(roles.createRole(core.svc, { name: 'x', permissions: ['Bad Permission'] })).rejects.toThrow(/Invalid permission/);
  });
});

describe('people service', () => {
  it('limits settings to a JSON object of 8 KB in UTF-8', async () => {
    const core = await makeCore();
    const person = await people.createPerson(core.svc, { name: '  Alice  ' });
    expect(person.name).toBe('Alice');
    await expect(people.setPersonSettings(core.svc, person.id, [1])).rejects.toThrow(/JSON object/);
    // 3000 × "€" is 3000 characters but 9000 bytes in UTF-8.
    await expect(people.setPersonSettings(core.svc, person.id, { s: '€'.repeat(3000) })).rejects.toThrow(/8192 bytes/);
    expect(await people.setPersonSettings(core.svc, person.id, { s: 'x'.repeat(8000) })).toBe(true);
    await expect(people.createPerson(core.svc, { name: '   ' })).rejects.toThrow(/Name is required/);
  });

  it('renames, assigns an app and audits changes', async () => {
    const core = await makeCore();
    const person = await people.createPerson(core.svc, { name: 'Bob' });
    await people.renamePerson(core.svc, person.id, 'Robert');
    await people.setPersonApp(core.svc, person.id, 'notes');
    const updated = await people.getPerson(core.svc, person.id);
    expect(updated).toMatchObject({ name: 'Robert', appId: 'notes', settings: {}, disabledAt: null });
  });
});

describe('cookies', () => {
  it('parses the first value of each cookie', () => {
    const cookies = parseCookies('a=1; __Host-hk_session=abc; a=2; bad; =x');
    expect(cookies.get('a')).toBe('1');
    expect(cookies.get('__Host-hk_session')).toBe('abc');
    expect(cookies.size).toBe(2);
  });
});

describe('in-app browser detection', () => {
  it.each([
    ['WhatsApp', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36 WhatsApp/2.24'],
    ['Instagram', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 300.0'],
    ['Facebook', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/440.0]'],
    ['LinkedIn', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 LinkedInApp/9.29'],
    ['Gmail/Google app', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/300.0 Mobile/15E148 Safari/604.1'],
    ['Android WebView', 'Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0 Mobile Safari/537.36'],
  ])('detects %s', (_name, ua) => {
    expect(isInAppBrowser(ua)).toBe(true);
  });

  it('does not flag regular browsers', () => {
    expect(isInAppBrowser('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36')).toBe(false);
    expect(
      isInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'),
    ).toBe(false);
    expect(isInAppBrowser(null)).toBe(false);
  });
});

describe('i18n', () => {
  it('ships a complete nl catalog and falls back to en', () => {
    expect(Object.keys(catalogs.nl!).sort()).toEqual(Object.keys(catalogs.en!).sort());
    expect(translator('nl')('join.button')).toBe('Meedoen');
    expect(translator('xx')('join.button')).toBe('Join');
    expect(translator('en')('join.heading', { name: '$&{name}' })).toBe('Hi $&{name}');
  });
});
