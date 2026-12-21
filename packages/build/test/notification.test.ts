import { describe, expect, it } from 'vitest';
import { clickTarget, isAppWindow, notificationTarget, readNotification } from '../runtime/notification';

const ORIGIN = 'https://home.example.com';

describe('service worker notifications', () => {
  it('opens paths on the instance', () => {
    expect(notificationTarget('/', ORIGIN)).toBe(`${ORIGIN}/`);
    expect(notificationTarget('/apps/notes/?id=1#top', ORIGIN)).toBe(`${ORIGIN}/apps/notes/?id=1#top`);
  });

  it.each([
    'https://evil.example/',
    '//evil.example/x',
    '/\\evil.example',
    '\\\\evil.example',
    'javascript:alert(1)',
    'apps/notes',
    '/a\tb',
    ' /x',
    '',
    42,
    null,
  ])('sends %j to the instance root instead', (url) => {
    expect(notificationTarget(url, ORIGIN)).toBe(`${ORIGIN}/`);
  });

  it('reads a payload, checking url and icon', () => {
    expect(readNotification(JSON.stringify({ title: 'Door', body: 'Open', url: '/x', tag: 't', icon: '/apps/notes/icon-512.png' }), ORIGIN)).toEqual({
      title: 'Door',
      body: 'Open',
      url: `${ORIGIN}/x`,
      tag: 't',
      icon: `${ORIGIN}/apps/notes/icon-512.png`,
    });
    expect(readNotification(JSON.stringify({ title: 'Door', url: 'https://evil.example/', icon: 'https://evil.example/i.png' }), ORIGIN)).toEqual({ title: 'Door', body: '', url: `${ORIGIN}/` });
  });

  it('returns null for an unreadable payload, so a generic notification is shown', () => {
    expect(readNotification(null, ORIGIN)).toBeNull();
    expect(readNotification('not json', ORIGIN)).toBeNull();
    expect(readNotification('"text"', ORIGIN)).toBeNull();
    expect(readNotification('{"body":"no title"}', ORIGIN)).toBeNull();
  });

  it('checks the click target again from the notification data', () => {
    expect(clickTarget({ url: `${ORIGIN}/apps/notes/` }, ORIGIN)).toBe(`${ORIGIN}/apps/notes/`);
    expect(clickTarget({ url: 'https://evil.example/' }, ORIGIN)).toBe(`${ORIGIN}/`);
    expect(clickTarget({ url: '/relative' }, ORIGIN)).toBe(`${ORIGIN}/`);
    expect(clickTarget(null, ORIGIN)).toBe(`${ORIGIN}/`);
  });

  it('only takes over app windows for a tap, never the admin section or setup', () => {
    const origin = 'https://home.example';
    expect(isAppWindow('https://home.example/', origin)).toBe(true);
    expect(isAppWindow('https://home.example/apps/notes/?x=1', origin)).toBe(true);
    expect(isAppWindow('https://home.example/admin/people', origin)).toBe(false);
    expect(isAppWindow('https://home.example/setup', origin)).toBe(false);
    expect(isAppWindow('https://home.example/join/abc', origin)).toBe(false);
    expect(isAppWindow('https://other.example/apps/notes/', origin)).toBe(false);
    expect(isAppWindow('not a url', origin)).toBe(false);
  });
});
