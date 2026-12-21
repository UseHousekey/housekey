import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, parsePublicOrigin, readConfig } from '../src/config';

const defaults = { assetsDir: '/srv/assets' };

describe('readConfig', () => {
  it('refuses to start without PUBLIC_ORIGIN and explains why', () => {
    const error = (() => {
      try {
        readConfig({}, defaults);
      } catch (e) {
        return e as Error;
      }
      throw new Error('no error');
    })();
    expect(error).toBeInstanceOf(ConfigError);
    expect(error.message).toMatch(/PUBLIC_ORIGIN is not set/);
    expect(error.message).toMatch(/Origin header would never match/);
    expect(error.message).toMatch(/invite link would be sent in clear text/);
    expect(error.message).toMatch(/HOUSEKEY_INSECURE_LOCAL=1/);
  });

  it('reads the settings with their defaults', () => {
    const config = readConfig({ PUBLIC_ORIGIN: 'https://Home.Example.com/' }, defaults);
    expect(config).toMatchObject({
      publicOrigin: 'https://home.example.com',
      insecureLocal: false,
      databasePath: resolve('/data/housekey.db'),
      port: 8787,
      host: undefined,
      assetsDir: '/srv/assets',
      trustedProxies: null,
      locale: undefined,
      setupCode: undefined,
      timeZone: undefined,
    });
    const custom = readConfig(
      { PUBLIC_ORIGIN: 'https://home.example.com:8443', DATABASE_PATH: '/x/hk.db', PORT: '9000', HOST: '0.0.0.0', ASSETS_DIR: '/a', LOCALE: 'nl', SETUP_CODE: 'abcdefghjkmnpq', TRUSTED_PROXIES: '172.16.0.0/12' },
      defaults,
    );
    expect(custom).toMatchObject({ publicOrigin: 'https://home.example.com:8443', databasePath: resolve('/x/hk.db'), port: 9000, host: '0.0.0.0', assetsDir: '/a', locale: 'nl', setupCode: 'abcdefghjkmnpq' });
    expect(custom.trustedProxies?.has('172.20.0.3')).toBe(true);
  });

  it('reads TIMEZONE as an IANA time zone and refuses anything else', () => {
    const base = { PUBLIC_ORIGIN: 'https://home.example.com' };
    expect(readConfig(base, defaults).timeZone).toBeUndefined();
    expect(readConfig({ ...base, TIMEZONE: ' Europe/Amsterdam ' }, defaults).timeZone).toBe('Europe/Amsterdam');
    expect(readConfig({ ...base, TIMEZONE: '' }, defaults).timeZone).toBeUndefined();
    expect(() => readConfig({ ...base, TIMEZONE: 'Amsterdam' }, defaults)).toThrow(/TIMEZONE "Amsterdam" is not a time zone; use an IANA name such as Europe\/Amsterdam/);
  });

  it('allows plain HTTP only on the loopback address with HOUSEKEY_INSECURE_LOCAL=1', () => {
    expect(readConfig({ HOUSEKEY_INSECURE_LOCAL: '1', PORT: '8790' }, defaults)).toMatchObject({
      insecureLocal: true,
      publicOrigin: 'http://localhost:8790',
      host: '127.0.0.1',
    });
    expect(readConfig({ HOUSEKEY_INSECURE_LOCAL: '1', HOST: '::1' }, defaults).host).toBe('::1');
    expect(() => readConfig({ HOUSEKEY_INSECURE_LOCAL: '1', HOST: '0.0.0.0' }, defaults)).toThrow(/only listens on this computer/);
  });

  it('reads HOUSEKEY_INSECURE_LOCAL as 1/true or 0/false/empty and refuses anything else', () => {
    expect(readConfig({ HOUSEKEY_INSECURE_LOCAL: 'true' }, defaults).insecureLocal).toBe(true);
    expect(readConfig({ HOUSEKEY_INSECURE_LOCAL: 'TRUE' }, defaults).insecureLocal).toBe(true);
    expect(() => readConfig({ HOUSEKEY_INSECURE_LOCAL: 'yes' }, defaults)).toThrow(/HOUSEKEY_INSECURE_LOCAL must be 1 or 0 \(got "yes"\)/);
    for (const off of ['0', 'false', '']) {
      expect(() => readConfig({ HOUSEKEY_INSECURE_LOCAL: off }, defaults), off).toThrow(/PUBLIC_ORIGIN is not set/);
    }
  });

  it('keeps the local database in the working folder and reports every database path as absolute', () => {
    expect(readConfig({ HOUSEKEY_INSECURE_LOCAL: '1' }, defaults).databasePath).toBe(resolve('.data/housekey.db'));
    expect(readConfig({ PUBLIC_ORIGIN: 'https://home.example.com' }, defaults).databasePath).toBe(resolve('/data/housekey.db'));
    expect(readConfig({ PUBLIC_ORIGIN: 'https://home.example.com', DATABASE_PATH: 'db/hk.db' }, defaults).databasePath).toBe(resolve('db/hk.db'));
  });

  it('prefers PUBLIC_ORIGIN over the insecure local mode', () => {
    expect(readConfig({ HOUSEKEY_INSECURE_LOCAL: '1', PUBLIC_ORIGIN: 'https://home.example.com' }, defaults)).toMatchObject({
      insecureLocal: false,
      publicOrigin: 'https://home.example.com',
      host: undefined,
    });
  });

  it('rejects a bad PORT or TRUSTED_PROXIES', () => {
    const origin = { PUBLIC_ORIGIN: 'https://home.example.com' };
    expect(() => readConfig({ ...origin, PORT: 'http' }, defaults)).toThrow(ConfigError);
    expect(() => readConfig({ ...origin, PORT: '70000' }, defaults)).toThrow(/not a port number/);
    expect(() => readConfig({ ...origin, TRUSTED_PROXIES: 'caddy' }, defaults)).toThrow(/"caddy" is not an IP address or CIDR range/);
    expect(() => readConfig({ ...origin, TRUSTED_PROXIES: '10.0.0.0/33' }, defaults)).toThrow(ConfigError);
    expect(() => readConfig({ ...origin, TRUSTED_PROXIES: ' , ' }, defaults)).toThrow(/lists no addresses/);
  });
});

describe('parsePublicOrigin', () => {
  it('accepts an https origin with an optional port', () => {
    expect(parsePublicOrigin('https://home.example.com')).toBe('https://home.example.com');
    expect(parsePublicOrigin(' https://home.example.com:8443/ ')).toBe('https://home.example.com:8443');
    expect(parsePublicOrigin('https://[2001:db8::1]')).toBe('https://[2001:db8::1]');
  });

  it('rejects anything else', () => {
    for (const value of [
      'http://home.example.com',
      'home.example.com',
      'https://home.example.com/housekey',
      'https://home.example.com/?x=1',
      'https://home.example.com/?',
      'https://home.example.com/#top',
      'https://user:pass@home.example.com',
      'ftp://home.example.com',
      'https://*.example',
      'https://home.example.com.',
    ]) {
      expect(() => parsePublicOrigin(value), value).toThrow(ConfigError);
    }
  });
});
