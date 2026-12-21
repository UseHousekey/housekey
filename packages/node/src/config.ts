import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { canonicalTimeZone } from '@housekey/core/internal';
import { TrustedProxies } from './client-ip.js';

export type NodeEnv = Readonly<Record<string, string | undefined>>;

/** The server's settings, read from environment variables by {@link readConfig}. */
export interface NodeConfig {
  /** Absolute path of the SQLite file (or `:memory:`). */
  databasePath: string;
  /** Scheme, host and port the browser uses. Every request URL is rebuilt from it. */
  publicOrigin: string;
  /** True for `HOUSEKEY_INSECURE_LOCAL=1`: plain HTTP on this machine only. */
  insecureLocal: boolean;
  trustedProxies: TrustedProxies | null;
  port: number;
  /** Bind address; undefined means every interface. */
  host: string | undefined;
  assetsDir: string;
  locale: string | undefined;
  setupCode: string | undefined;
  /** `TIMEZONE`: the time zone daily jobs run by instead of the one stored at setup. */
  timeZone: string | undefined;
}

/** A configuration problem; the message tells the operator what to change. */
export class ConfigError extends Error {
  override name = 'ConfigError';
}

export const DEFAULT_DATABASE_PATH = '/data/housekey.db';
/** The default in the insecure local mode, relative to the working folder (ignored by git). */
export const LOCAL_DATABASE_PATH = '.data/housekey.db';
export const DEFAULT_PORT = 8787;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const MISSING_ORIGIN = `PUBLIC_ORIGIN is not set. Set it to the HTTPS address people open, for example PUBLIC_ORIGIN=https://home.example.com, and put a reverse proxy that terminates TLS in front of this server.
Housekey needs it for two reasons. Behind a proxy every request reaches this server as plain HTTP for an internal host name, so the browser's Origin header would never match and every sign-in and save would be refused. And without HTTPS an invite link would be sent in clear text and used up for nothing, because the browser drops the secure session cookie.
For a quick try on this computer only, set HOUSEKEY_INSECURE_LOCAL=1 instead: the server then listens on the loopback address over plain HTTP.`;

/** Checks `PUBLIC_ORIGIN` and returns it normalized: an https URL with a host, an optional port and nothing else. */
export function parsePublicOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ConfigError(`PUBLIC_ORIGIN "${value}" is not a URL; use the form https://home.example.com`);
  }
  if (url.protocol !== 'https:') {
    throw new ConfigError(`PUBLIC_ORIGIN must start with https:// (got "${value}"). Passkeys, the secure session cookie and invites need HTTPS; let your reverse proxy terminate TLS.`);
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || /[?#]$/.test(value.trim())) {
    throw new ConfigError(`PUBLIC_ORIGIN must be only a scheme and host, with an optional port, such as https://home.example.com (got "${value}"). Housekey cannot run under a sub-path.`);
  }
  // No browser sends a wildcard or a trailing-dot host as its Origin, so every write would be refused.
  if (url.hostname.includes('*') || url.hostname.endsWith('.')) {
    throw new ConfigError(`PUBLIC_ORIGIN "${value}" is not a host name a browser opens; use the exact host name people open, such as https://home.example.com`);
  }
  return url.origin;
}

function parsePort(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return DEFAULT_PORT;
  if (!/^\d{1,5}$/.test(value.trim()) || Number(value) > 65535) throw new ConfigError(`PORT "${value}" is not a port number`);
  return Number(value);
}

function parseFlag(name: string, value: string | undefined): boolean {
  const v = value?.trim().toLowerCase() ?? '';
  if (v === '1' || v === 'true') return true;
  if (v === '' || v === '0' || v === 'false') return false;
  throw new ConfigError(`${name} must be 1 or 0 (got "${value}")`);
}

function isLoopback(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase()) || (isIP(host) === 4 && host.startsWith('127.'));
}

/**
 * Reads the configuration from environment variables: `PUBLIC_ORIGIN`, `HOUSEKEY_INSECURE_LOCAL`,
 * `DATABASE_PATH`, `PORT`, `HOST`, `TRUSTED_PROXIES`, `ASSETS_DIR`, `LOCALE`, `SETUP_CODE` and `TIMEZONE`.
 * Throws a {@link ConfigError} that explains what to change.
 */
export function readConfig(env: NodeEnv, defaults: { assetsDir: string }): NodeConfig {
  const value = (name: string) => {
    const v = env[name]?.trim();
    return v === undefined || v === '' ? undefined : v;
  };
  const port = parsePort(env.PORT);
  const insecureLocal = parseFlag('HOUSEKEY_INSECURE_LOCAL', env.HOUSEKEY_INSECURE_LOCAL);
  const originValue = value('PUBLIC_ORIGIN');
  let publicOrigin: string;
  let host = value('HOST');
  if (originValue !== undefined) {
    publicOrigin = parsePublicOrigin(originValue);
  } else if (insecureLocal) {
    host ??= '127.0.0.1';
    if (!isLoopback(host)) {
      throw new ConfigError(`HOUSEKEY_INSECURE_LOCAL only listens on this computer, but HOST is "${host}". Remove HOST, or set PUBLIC_ORIGIN and use HTTPS.`);
    }
    publicOrigin = `http://localhost:${port}`;
  } else {
    throw new ConfigError(MISSING_ORIGIN);
  }

  let trustedProxies: TrustedProxies | null = null;
  const proxies = value('TRUSTED_PROXIES');
  if (proxies !== undefined) {
    try {
      trustedProxies = TrustedProxies.parse(proxies);
    } catch (error) {
      throw new ConfigError((error as Error).message);
    }
  }

  const zoneValue = value('TIMEZONE');
  const timeZone = zoneValue === undefined ? undefined : canonicalTimeZone(zoneValue);
  if (timeZone === null) throw new ConfigError(`TIMEZONE "${zoneValue}" is not a time zone; use an IANA name such as Europe/Amsterdam or UTC`);

  const databasePath = value('DATABASE_PATH') ?? (originValue === undefined ? LOCAL_DATABASE_PATH : DEFAULT_DATABASE_PATH);
  return {
    databasePath: databasePath === ':memory:' ? databasePath : resolve(databasePath),
    publicOrigin,
    insecureLocal: originValue === undefined,
    trustedProxies,
    port,
    host,
    assetsDir: value('ASSETS_DIR') ?? defaults.assetsDir,
    locale: value('LOCALE'),
    setupCode: env.SETUP_CODE,
    timeZone,
  };
}
