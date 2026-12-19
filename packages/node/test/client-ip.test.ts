import { describe, expect, it } from 'vitest';
import { clientIp, TrustedProxies } from '../src/client-ip';

describe('clientIp', () => {
  const proxies = TrustedProxies.parse('10.0.0.0/8, 192.0.2.10 fd00::/8');

  it('uses the socket address without trusted proxies, whatever the headers say', () => {
    expect(clientIp('203.0.113.7', '198.51.100.1', null)).toBe('203.0.113.7');
    expect(clientIp('::ffff:203.0.113.7', null, null)).toBe('203.0.113.7');
    expect(clientIp('2001:DB8::1', null, null)).toBe('2001:db8::1');
    expect(clientIp(undefined, '198.51.100.1', null)).toBeNull();
  });

  it('ignores X-Forwarded-For from a peer that is not a trusted proxy', () => {
    expect(clientIp('203.0.113.7', '198.51.100.1', proxies)).toBe('203.0.113.7');
    expect(clientIp('11.0.0.1', '10.0.0.2', proxies)).toBe('11.0.0.1');
  });

  it('takes the right-most hop that is not a trusted proxy', () => {
    expect(clientIp('10.0.0.2', '198.51.100.1', proxies)).toBe('198.51.100.1');
    expect(clientIp('::ffff:10.0.0.2', '198.51.100.1', proxies)).toBe('198.51.100.1');
    expect(clientIp('192.0.2.10', 'spoofed-by-client, 1.2.3.4, 198.51.100.1, 10.9.9.9', proxies)).toBe('198.51.100.1');
    expect(clientIp('fd00::5', '2001:db8::7', proxies)).toBe('2001:db8::7');
    expect(clientIp('10.0.0.2', '[2001:db8::7]:4711', proxies)).toBe('2001:db8::7');
    expect(clientIp('10.0.0.2', '198.51.100.1:4711', proxies)).toBe('198.51.100.1');
  });

  it('stops at the nearest trusted hop when the chain is all proxies, empty or garbage', () => {
    expect(clientIp('10.0.0.2', null, proxies)).toBe('10.0.0.2');
    expect(clientIp('10.0.0.2', '10.1.1.1, 10.2.2.2', proxies)).toBe('10.1.1.1');
    expect(clientIp('10.0.0.2', 'unknown', proxies)).toBe('10.0.0.2');
    expect(clientIp('10.0.0.2', '198.51.100.1, , 10.3.3.3', proxies)).toBe('10.3.3.3');
  });
});

describe('TrustedProxies', () => {
  it('matches IPv4 and IPv6 addresses and ranges, including IPv4-mapped IPv6', () => {
    const proxies = TrustedProxies.parse('127.0.0.1,::1 172.16.0.0/12 ::ffff:192.0.2.1 2001:db8::/32');
    expect(proxies.has('127.0.0.1')).toBe(true);
    expect(proxies.has('::ffff:127.0.0.1')).toBe(true);
    expect(proxies.has('::1')).toBe(true);
    expect(proxies.has('172.31.255.255')).toBe(true);
    expect(proxies.has('172.32.0.1')).toBe(false);
    expect(proxies.has('192.0.2.1')).toBe(true);
    expect(proxies.has('2001:db8:ffff::1')).toBe(true);
    expect(proxies.has('2001:db9::1')).toBe(false);
    expect(proxies.has('not-an-ip')).toBe(false);
  });

  it('reports catch-all ranges, which trust every address', () => {
    expect(TrustedProxies.parse('0.0.0.0/0, 10.0.0.0/8 ::/0').catchAll).toEqual(['0.0.0.0/0', '::/0']);
    expect(TrustedProxies.parse('10.0.0.0/8').catchAll).toEqual([]);
  });

  it('refuses an IPv4-mapped IPv6 range and suggests the IPv4 range', () => {
    expect(() => TrustedProxies.parse('::ffff:10.0.0.0/8')).toThrow(/write the IPv4 range instead/);
    expect(TrustedProxies.parse('::ffff:10.0.0.1').has('10.0.0.1')).toBe(true);
  });

  it('suggests listing the proxy\'s fixed address for a host name', () => {
    expect(() => TrustedProxies.parse('caddy')).toThrow(/fixed address .* list exactly that/);
    expect(() => TrustedProxies.parse('caddy')).not.toThrow(/subnet/);
  });

  it('rejects entries that are not addresses or ranges', () => {
    for (const value of ['localhost', '10.0.0.0/', '10.0.0.0/8/1', '10.0.0.256', '::1/129', '']) {
      expect(() => TrustedProxies.parse(value), value).toThrow();
    }
  });
});
