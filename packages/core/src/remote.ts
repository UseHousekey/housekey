import type { Context } from 'hono';
import { viewedPerson, type CoreDeps, type HkEnv, type HousekeyApp } from './app.js';
import { newId } from './crypto.js';
import { readCappedBytes } from './http/body.js';
import { errorResponse, HkHttpError } from './http/errors.js';
import { ModuleError, SIGNED_IN, type HousekeyModule, type LocalText, type ModulePermission, type ModuleSecret, type ModuleSecrets, type RegisteredModule } from './modules.js';
import type { TokenSigner } from './services/signing.js';

/**
 * Where a remote module's service is:
 * - a URL (`"https://lights.example.com/api"`, or `{ url }`);
 * - `{ secret: "LIGHTS_URL" }`: the URL is the value of that module secret, so it needn't be in the code;
 * - `{ binding: "LIGHTS" }`: a Cloudflare service binding to another Worker (Cloudflare only).
 */
export type RemoteTarget = string | { url: string } | { secret: string } | { binding: string };

/** How the framework forwards requests to a remote module's service; set by `remoteModule()`. */
export interface RemoteConfig {
  target: RemoteTarget;
  /** The permission a person needs for any request; see `RemoteModuleOptions.permission`. */
  permission?: string;
  /** Put the visitor's IP address in the token (`ip`). */
  clientIp?: boolean;
  /** How long the service gets to send its response headers, in milliseconds. */
  timeoutMs?: number;
  /** Largest request body forwarded, in bytes. */
  maxBodyBytes?: number;
  /**
   * Allow plain `http:` to any host. For a home network name (`homeassistant.local`), a Compose
   * service name or a Tailscale address; you vouch that the path never leaves networks you trust.
   */
  allowHttp?: boolean;
}

export interface RemoteModuleOptions extends RemoteConfig {
  /** `^[a-z][a-z0-9]{1,31}$`, not a reserved id; requests to `/api/<id>/…` go to the service. */
  id: string;
  /** Name shown in the admin role editor; the id when absent. */
  name?: LocalText;
  /** Permissions the service checks; ids start with `<id>.`. The token carries the ones the person holds. */
  permissions?: readonly ModulePermission[];
  /**
   * The permission a person needs before anything is forwarded: one of `permissions`, or
   * `"signed-in"` for anyone with a session. When absent, any one of the module's declared
   * permissions is enough; a module that declares none must say `"signed-in"`.
   */
  permission?: string;
  /**
   * Only to describe the `{ secret }` target in your own words; it is added with a standard
   * description when missing. Housekey sends no secrets to a remote service.
   */
  secrets?: readonly ModuleSecret[];
}

export const DEFAULT_REMOTE_TIMEOUT_MS = 5_000;
export const MAX_REMOTE_TIMEOUT_MS = 60_000;
export const DEFAULT_REMOTE_MAX_BODY_BYTES = 1024 * 1024;
export const MAX_REMOTE_MAX_BODY_BYTES = 16 * 1024 * 1024;
/** Seconds a token is valid. */
export const REMOTE_TOKEN_LIFETIME_S = 60;

const REMOTE_KEYS = new Set(['target', 'permission', 'clientIp', 'timeoutMs', 'maxBodyBytes', 'allowHttp']);
const BINDING_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Bindings the Cloudflare adapter itself uses. */
const RESERVED_BINDINGS = new Set(['ASSETS', 'DB']);
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** Request headers passed on to the service; everything else (cookies, credentials, forwarding and identity headers) stays behind. */
const FORWARDED_REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'content-type',
  'content-language',
  'if-match',
  'if-none-match',
  'if-modified-since',
  'if-unmodified-since',
  'if-range',
  'range',
  'user-agent',
];
/** Response headers passed back; the framework then adds its own API headers. */
const FORWARDED_RESPONSE_HEADERS = ['content-type', 'content-language', 'content-disposition', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'retry-after'];

const TARGET_SECRET_DESCRIPTION: LocalText = {
  en: 'The address (URL) of the service this module forwards to.',
  nl: 'Het adres (URL) van de dienst waar deze module verzoeken naartoe stuurt.',
};

/**
 * A module whose routes live in a separate service (another language, a server at home, a
 * separate deploy). Housekey checks the session, the permission, the origin and view-as as for
 * any module, then forwards `/api/<id>/<rest>?<query>` to the target with a short-lived signed
 * token (ES256, public keys at `/api/hk/jwks`) in `Authorization: Bearer`. It has no migrations
 * and no database access. List it in `modules` next to the in-process modules.
 */
export function remoteModule(options: RemoteModuleOptions): HousekeyModule {
  const { id, name, permissions = [], secrets = [], ...remote } = options;
  const target: unknown = remote.target;
  const targetSecret = typeof target === 'object' && target !== null && 'secret' in target ? (target as { secret: unknown }).secret : undefined;
  const declared =
    typeof targetSecret === 'string' && Array.isArray(secrets) && !secrets.some((s) => s?.id === targetSecret)
      ? [...secrets, { id: targetSecret, description: TARGET_SECRET_DESCRIPTION }]
      : secrets;
  return {
    id,
    ...(name === undefined ? {} : { name }),
    permissions,
    migrations: [],
    secrets: declared,
    routes() {},
    remote,
  };
}

type ParsedTarget = { kind: 'url'; url: string } | { kind: 'secret'; id: string } | { kind: 'binding'; name: string };

function parseTarget(target: unknown): ParsedTarget | null {
  if (typeof target === 'string') return { kind: 'url', url: target };
  if (typeof target !== 'object' || target === null || Array.isArray(target)) return null;
  const keys = Object.keys(target);
  if (keys.length !== 1) return null;
  const value: unknown = (target as Record<string, unknown>)[keys[0]!];
  if (typeof value !== 'string') return null;
  if (keys[0] === 'url') return { kind: 'url', url: value };
  if (keys[0] === 'secret') return { kind: 'secret', id: value };
  if (keys[0] === 'binding') return { kind: 'binding', name: value };
  return null;
}

/**
 * Whether a URL's `hostname` is a loopback or private address written as such (`localhost`,
 * `127.0.0.1`, `10.x`, `172.16-31.x`, `192.168.x`, `[::1]`, `[fc00::/7]`). Names are not
 * resolved, so a public name pointing at a private address doesn't count. Plain `http:` to such an
 * address doesn't leave the home network.
 */
export function isLocalAddress(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    const v6 = host.slice(1, -1);
    return v6 === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(v6);
  }
  return false;
}

/** A target URL split into what the gateway needs: origin and base path without a trailing slash. */
export interface TargetBase {
  origin: string;
  basePath: string;
}

/**
 * Checks a target URL. The token is a bearer credential for a minute, so plain HTTP is only
 * accepted for loopback and private addresses, or with `allowHttp`, which allows plain `http:` to
 * any host: for a home network name (`homeassistant.local`), a Compose service name or a Tailscale
 * address, where the owner vouches that the path never leaves networks they trust. Problems never
 * repeat the URL, which may come from a secret.
 */
export function parseTargetUrl(raw: string, allowHttp: boolean): TargetBase | { problem: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { problem: 'is not a valid URL' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { problem: 'must start with https:// (or http:// for a local address)' };
  if (url.username || url.password) return { problem: 'must not contain a user name or password' };
  if (raw.includes('?') || raw.includes('#')) return { problem: 'must not contain a query or fragment' };
  if (url.protocol === 'http:' && !allowHttp && !isLocalAddress(url.hostname)) {
    return { problem: 'must use https: (plain http: is accepted for loopback and private addresses, or for a home network name with allowHttp: true)' };
  }
  return { origin: url.origin, basePath: url.pathname.replace(/\/+$/, '') };
}

function isPositiveInt(value: unknown, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max;
}

/** Startup checks for a module made by `remoteModule()`; `routeCount` is what its `routes()` registered. */
export function checkRemote(module: HousekeyModule, fail: (message: string) => void, declared: ReadonlySet<string>, secretIds: ReadonlySet<string>, routeCount: number): void {
  const remote = module.remote as unknown;
  if (typeof remote !== 'object' || remote === null) {
    fail('remote must be made by remoteModule()');
    return;
  }
  const config = remote as RemoteConfig;
  for (const key of Object.keys(config)) if (!REMOTE_KEYS.has(key)) fail(`unknown remote option "${key}"`);
  if (Array.isArray(module.migrations) && module.migrations.length > 0) fail("a remote module has no migrations: it doesn't use Housekey's database");
  if (routeCount > 0) fail('a remote module has no routes of its own: requests are forwarded to its target');
  if (config.permission === undefined) {
    if (declared.size === 0) fail(`declares no permissions, so it needs permission: "${SIGNED_IN}" to say that anyone signed in may use it`);
  } else if (config.permission !== SIGNED_IN && !declared.has(config.permission)) {
    fail(`permission "${String(config.permission)}" is not declared by the module (or use "${SIGNED_IN}")`);
  }
  if (config.clientIp !== undefined && typeof config.clientIp !== 'boolean') fail('clientIp must be true or false');
  if (config.allowHttp !== undefined && typeof config.allowHttp !== 'boolean') fail('allowHttp must be true or false');
  if (config.timeoutMs !== undefined && !isPositiveInt(config.timeoutMs, MAX_REMOTE_TIMEOUT_MS)) fail(`timeoutMs must be a whole number of milliseconds up to ${MAX_REMOTE_TIMEOUT_MS}`);
  if (config.maxBodyBytes !== undefined && !isPositiveInt(config.maxBodyBytes, MAX_REMOTE_MAX_BODY_BYTES)) fail(`maxBodyBytes must be a whole number of bytes up to ${MAX_REMOTE_MAX_BODY_BYTES}`);
  const target = parseTarget(config.target);
  if (!target) {
    fail('target must be a URL, { url }, { secret } or { binding }');
    return;
  }
  for (const id of secretIds) {
    if (target.kind !== 'secret' || id !== target.id) fail(`secret "${id}" is not used: Housekey sends no secrets to a remote service; its only secret is a { secret } target`);
  }
  if (target.kind === 'url') {
    const parsed = parseTargetUrl(target.url, config.allowHttp === true);
    if ('problem' in parsed) fail(`target ${parsed.problem}`);
  } else if (target.kind === 'secret') {
    if (!secretIds.has(target.id)) fail(`target secret "${target.id}" must be one of the module's secrets`);
  } else if (!BINDING_NAME.test(target.name) || RESERVED_BINDINGS.has(target.name)) {
    fail(`target binding "${target.name}" must be the name of a service binding (not ASSETS or DB)`);
  }
}

/** Something that answers requests: a Cloudflare service binding. */
export interface ServiceFetcher {
  fetch(request: Request): Promise<Response>;
}

/** Looks up a Cloudflare service binding by name; `undefined` when there is none. */
export type ServiceSource = (name: string) => ServiceFetcher | undefined;

export interface Upstream extends TargetBase {
  send(request: Request): Promise<Response>;
}

export interface RemoteSetup {
  /** By module id: where to send requests, or `null` while the module is not configured. */
  upstreams: ReadonlyMap<string, Upstream | null>;
}

/**
 * Resolves each remote module's target once, when the core is created. A binding target without
 * service bindings on this platform (Node) is a startup error. A target secret that is not set
 * already answers 503; one that is no usable URL, or an unknown binding, does too, with one log
 * line (never the URL).
 */
export function resolveRemotes(
  registered: readonly RegisteredModule[],
  secrets: ModuleSecrets,
  services: ServiceSource | undefined,
  fetcher: (request: Request) => Promise<Response>,
): RemoteSetup {
  const upstreams = new Map<string, Upstream | null>();
  const problems: string[] = [];
  for (const { module } of registered) {
    if (!module.remote) continue;
    const config = module.remote;
    const target = parseTarget(config.target)!;
    const unconfigured = (reason: string) => {
      console.error(`housekey: module "${module.id}" is not configured: ${reason}, so its routes answer 503 module_unconfigured`);
      upstreams.set(module.id, null);
    };
    if (target.kind === 'binding') {
      if (!services) {
        problems.push(
          `module "${module.id}": a service binding target only works on Cloudflare; here, give the service's URL instead (target: "https://…", or { secret: "${module.id.toUpperCase()}_URL" })`,
        );
        continue;
      }
      const binding = services(target.name);
      if (!binding) unconfigured(`the Worker has no service binding named ${target.name} (add it under "services" in wrangler.jsonc)`);
      else upstreams.set(module.id, { origin: `https://${module.id}.housekey.internal`, basePath: '', send: (request) => binding.fetch(request) });
      continue;
    }
    if (target.kind === 'secret' && secrets.missing.has(module.id)) {
      upstreams.set(module.id, null);
      continue;
    }
    const raw = target.kind === 'secret' ? secrets.values.get(module.id)![target.id]!.trim() : target.url;
    const parsed = parseTargetUrl(raw, config.allowHttp === true);
    // A literal URL was checked at startup; only a secret's value can fail here.
    if ('problem' in parsed) unconfigured(`the value of ${target.kind === 'secret' ? target.id : 'target'} ${parsed.problem}`);
    else upstreams.set(module.id, { ...parsed, send: fetcher });
  }
  if (problems.length > 0) throw new ModuleError(problems);
  return { upstreams };
}

/**
 * The service URL for the rest of a request path, or null when the rest could leave the target's
 * base path: encoded slashes or backslashes, dot segments (also percent-encoded, with `;`
 * parameters such as `..;`, or made of more dots), double-encoded dots, slashes and semicolons,
 * empty segments, or anything the URL parser would rewrite.
 */
export function upstreamUrl(upstream: TargetBase, rest: string, search: string): URL | null {
  if (rest !== '' && !rest.startsWith('/')) return null;
  if (/%(2f|5c|00)/i.test(rest) || /%25(2e|2f|5c|3b|00)/i.test(rest) || rest.includes('\\') || rest.includes('//')) return null;
  for (const segment of rest.split('/').slice(1)) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    // Servlet containers drop `;params` from a segment before resolving dot segments, and some
    // servers trim spaces or treat `...` as `..`, so any all-dots name could climb out of the base path.
    if (/^\.+$/.test(decoded.split(';', 1)[0]!.trim())) return null;
  }
  const path = upstream.basePath + rest;
  let url: URL;
  try {
    url = new URL(upstream.origin + (path === '' ? '/' : path) + search);
  } catch {
    return null;
  }
  if (url.origin !== upstream.origin || url.pathname !== (path === '' ? '/' : path)) return null;
  if (upstream.basePath !== '' && url.pathname !== upstream.basePath && !url.pathname.startsWith(`${upstream.basePath}/`)) return null;
  return url;
}

function forwardedHeaders(incoming: Headers): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = incoming.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

/** Error text for the log without the target, which may come from a secret. */
function describeFailure(err: unknown, upstream: TargetBase): string {
  const parts: string[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 3 && current; depth++) {
    if (current instanceof Error) {
      const code = (current as { code?: unknown }).code;
      parts.push(`${current.name}: ${current.message}${typeof code === 'string' ? ` (${code})` : ''}`);
      current = current.cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  const origin = new URL(upstream.origin);
  const values = [
    ...(upstream.basePath !== '' ? [upstream.origin + upstream.basePath] : []),
    ...(upstream.basePath.length > 1 ? [upstream.basePath] : []),
    upstream.origin,
    origin.host,
    origin.hostname,
  ];
  return values.reduce((text, value) => text.split(value).join('[target]'), parts.join(' <- '));
}

function passOn(response: Response, method: string): Response {
  const headers = new Headers();
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const empty = method === 'HEAD' || response.status === 204 || response.status === 304;
  if (empty) void response.body?.cancel().catch(() => {});
  return new Response(empty ? null : response.body, { status: response.status, headers });
}

/** Mounts the gateway for each remote module at `/api/<id>` and `/api/<id>/*`. */
export function registerRemoteRoutes(app: HousekeyApp, deps: CoreDeps, registered: readonly RegisteredModule[], secrets: ModuleSecrets, setup: RemoteSetup, signer: TokenSigner): void {
  for (const { module } of registered) {
    const config = module.remote;
    if (!config) continue;
    const prefix = `/api/${module.id}`;
    const ownPrefix = `${module.id}.`;
    const declared = new Set(module.permissions.map((p) => p.id));
    const timeoutMs = config.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
    const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_REMOTE_MAX_BODY_BYTES;
    const may = (permissions: readonly string[]) =>
      config.permission === SIGNED_IN || (config.permission === undefined ? permissions.some((p) => declared.has(p)) : permissions.includes(config.permission));
    const log = (message: string) => console.error(`housekey: module ${module.id}: ${message}`);

    const handler = async (c: Context<HkEnv>) => {
      const result = await deps.auth(c);
      if (result.status === 'none') return errorResponse('unauthenticated');
      if (result.status === 'revoked') return errorResponse('revoked');
      const viewed = viewedPerson(result);
      if (!may(viewed.permissions)) return errorResponse('forbidden');
      const upstream = secrets.missing.has(module.id) ? null : (setup.upstreams.get(module.id) ?? null);
      if (!upstream) return errorResponse('module_unconfigured');

      const request = c.req.raw;
      const url = new URL(request.url);
      const target = upstreamUrl(upstream, url.pathname.slice(prefix.length), url.search);
      if (!target) return errorResponse('not_found');

      const method = request.method.toUpperCase();
      let body: Uint8Array<ArrayBuffer> | null = null;
      if (method !== 'GET' && method !== 'HEAD') {
        const declaredLength = Number(request.headers.get('Content-Length') ?? '0');
        if (declaredLength > maxBodyBytes) {
          void request.body?.cancel().catch(() => {});
          throw HkHttpError.of('payload_too_large', `Body exceeds ${maxBodyBytes} bytes`);
        }
        body = await readCappedBytes(request, maxBodyBytes);
      }

      const now = Math.floor(deps.svc.clock() / 1000);
      const claims: Record<string, unknown> = {
        iss: url.origin,
        sub: viewed.person.id,
        aud: module.id,
        name: viewed.person.name,
        permissions: viewed.permissions.filter((p) => p.startsWith(ownPrefix)).sort(),
        viewAs: result.readOnly,
        iat: now,
        exp: now + REMOTE_TOKEN_LIFETIME_S,
        jti: newId(deps.svc.random),
      };
      if (config.clientIp === true) claims.ip = c.env.platform.clientIp;
      const headers = forwardedHeaders(request.headers);
      headers.set('Authorization', `Bearer ${await signer.sign(claims)}`);

      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), timeoutMs)));
      let response: Response;
      try {
        const sent = upstream.send(new Request(target, { method, headers, body, redirect: 'manual', signal: controller.signal }));
        // A late failure after the timeout answered must not become an unhandled rejection.
        sent.catch(() => {});
        const outcome = await Promise.race([sent, timedOut]);
        if (outcome === 'timeout') {
          controller.abort();
          log(`the service did not answer within ${timeoutMs} ms (raise timeoutMs if it needs longer)`);
          return errorResponse('upstream_timeout');
        }
        response = outcome;
      } catch (err) {
        log(`could not reach the service: ${describeFailure(err, upstream)}`);
        return errorResponse('upstream_unavailable');
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }

      const status = response.status;
      const refused = status === 401 || status === 407;
      if ((status >= 300 && status < 400 && status !== 304) || refused || status < 200 || status > 599) {
        void response.body?.cancel().catch(() => {});
        log(
          refused
            ? `the service answered ${status}: it refused the token (check the issuer, audience and keys it verifies with)`
            : `the service answered ${status}, which is not passed on (redirects are not followed)`,
        );
        return errorResponse('upstream_unavailable');
      }
      return passOn(response, method);
    };
    app.on(METHODS, [prefix, `${prefix}/*`], handler);
  }
}
