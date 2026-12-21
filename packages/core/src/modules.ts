import type { Context } from 'hono';
import { loggable, viewedPerson, type CoreDeps, type HkEnv, type HousekeyApp } from './app.js';
import type { HkDb } from './db.js';
import { readJsonBody, DEFAULT_MAX_BODY_BYTES } from './http/body.js';
import { errorResponse, HkHttpError, jsonError } from './http/errors.js';
import { lintModuleMigrationSql } from './migration-lint.js';
import type { Migration } from './migrator.js';
import { SingleAdminError, ValidationError } from './services/errors.js';
import { checkRemote, type RemoteConfig } from './remote.js';
import { PERMISSION_PATTERN } from './services/permissions.js';
import { checkLive, LiveHub, livePublisher, type CreateLiveHubOptions, type ModuleLive } from './live.js';

/** Text shown to the admin: one string, or one string per locale (`en` is required and the fallback). */
export type LocalText = string | ({ en: string } & Record<string, string>);

export interface ModulePermission {
  /** `<moduleId>.<name>`, matching `^[a-z0-9][a-z0-9._:-]{0,63}$`. */
  id: string;
  /** Short name shown in the admin role editor; the id when absent. */
  label?: LocalText;
  /** What the permission allows, shown under the label. */
  description: LocalText;
}

export interface ModuleMigration {
  /** `^[0-9]{4}_[a-z0-9_]+$`, unique within the module; recorded as `<moduleId>/<id>`. */
  id: string;
  /** SQL statements separated by lines `--> statement-breakpoint`. */
  sql: string;
}

/**
 * A value the module needs from the deployment, such as an access token for another service. It is
 * an environment variable (Cloudflare: a Worker secret; Node: the process environment), never part
 * of the code or the database.
 */
export interface ModuleSecret {
  /**
   * The environment variable name: upper-case letters, digits and `_`, starting with the upper-cased
   * module id and `_` (`LIGHT_HA_TOKEN` for module `light`).
   */
  id: string;
  /** What the value is and where to get it, shown to the admin next to "set" or "not set". */
  description: LocalText;
}

/** Server code added to Housekey: API routes under `/api/<id>`, own tables and own permissions. */
export interface HousekeyModule {
  /** `^[a-z][a-z0-9]{1,31}$` (no dash: it is also the table prefix), not a reserved id. */
  id: string;
  /** Name shown in the admin role editor; the id when absent. */
  name?: LocalText;
  permissions: readonly ModulePermission[];
  /** Ordered and forward-only; applied after the framework's own migrations. */
  migrations: readonly ModuleMigration[];
  /**
   * Values the module reads from the deployment's environment, available as `c.secrets`. While one
   * of them is not set (or empty), every route of the module answers 503 `module_unconfigured`; the
   * rest of the instance keeps working.
   */
  secrets?: readonly ModuleSecret[];
  routes(router: ModuleRouter): void;
  /** Topics browsers can subscribe to, and optionally a source that publishes to them while someone does. */
  live?: ModuleLive;
  /**
   * Set by `remoteModule()`: requests to `/api/<id>/…` are forwarded to a separate service
   * instead of handled by routes.
   */
  remote?: RemoteConfig;
}

export type ModuleHandler = (c: ModuleContext) => Response | Promise<Response>;

export interface RouteOptions {
  /** A permission the module declared, or `"signed-in"` for anyone with a valid session. */
  permission: string;
}

/** Registers routes. Paths use Hono syntax (`/:id`) relative to `/api/<moduleId>`; the module root is `/`. */
export interface ModuleRouter {
  get(path: string, opts: RouteOptions, handler: ModuleHandler): void;
  post(path: string, opts: RouteOptions, handler: ModuleHandler): void;
  put(path: string, opts: RouteOptions, handler: ModuleHandler): void;
  patch(path: string, opts: RouteOptions, handler: ModuleHandler): void;
  delete(path: string, opts: RouteOptions, handler: ModuleHandler): void;
}

/** The person a module request acts for: the signed-in person, or the person an admin views as. */
export interface ModulePerson {
  id: string;
  name: string;
  permissions: string[];
  settings: Record<string, unknown>;
}

export interface ModuleContext {
  request: Request;
  url: URL;
  /** Route parameters, decoded. */
  params: Record<string, string>;
  person: ModulePerson;
  /**
   * True while an admin views the app as this person. The framework then refuses every method but
   * GET and HEAD before the handler runs, so GET handlers must never write.
   */
  viewAs: boolean;
  db: HkDb;
  /**
   * This module's declared secrets by id, frozen. Every declared secret is in it: while one is not
   * set, the framework answers 503 `module_unconfigured` before the handler runs. Never put a value
   * in a response or a log message.
   */
  secrets: Readonly<Record<string, string>>;
  /**
   * The visitor's IP address as the adapter sees it (Cloudflare: `CF-Connecting-IP`; Node: the socket
   * peer, or the forwarded address when the peer is a trusted proxy); `null` when unknown. A coarse
   * location hint at most, never proof of who someone is.
   */
  clientIp: string | null;
  /** Keeps work running after the response has been sent. */
  waitUntil(promise: Promise<unknown>): void;
  /**
   * Sends an event to the browsers subscribed to `topic`, one of this module's live topics: only
   * to people who hold the topic's permission, and with `to` only to those person ids. Events are
   * never kept, so an app loads the current state with its normal GET on `reset` and applies (or
   * reloads on) each message. Fire and forget: it returns at once. Does nothing while an admin views
   * as someone. Throws a `TypeError` for an undeclared topic or data that isn't JSON, and a
   * `RangeError` for data over 64 KB as JSON.
   */
  publish(topic: string, data: unknown, options?: { to?: readonly string[] }): void;
  /**
   * Reads a JSON body: requires `Content-Type: application/json` (else 415), at most `maxBytes`
   * counted while streaming (default 65536; else 413) and valid JSON (else 400). The error
   * response is sent for you when you let the error propagate.
   */
  readJson<T = unknown>(opts?: { maxBytes?: number }): Promise<T>;
  json(body: unknown, status?: number): Response;
  /**
   * The standard error body `{ "error": code, "reason"?: options.reason, "message"?: message }`. For
   * custom headers, return your own `Response`; the framework headers are still added.
   */
  error(status: number, code: string, message?: string, options?: { reason?: string }): Response;
}

/** Route permission that only requires a valid session. */
export const SIGNED_IN = 'signed-in';
export const MODULE_ID_PATTERN = /^[a-z][a-z0-9]{1,31}$/;
export const MODULE_MIGRATION_ID_PATTERN = /^[0-9]{4}_[a-z0-9_]+$/;
/**
 * Ids used by framework URLs (`/api/me`, `/api/admin`, …) and the framework migration prefix `hk/`.
 * This list is frozen: new framework endpoints only go under `/api/hk/`, `/api/me/` and
 * `/api/admin/`, so every other id stays available to modules.
 */
export const RESERVED_MODULE_IDS: readonly string[] = ['me', 'admin', 'setup', 'hk', 'pair', 'join', 'auth', 'apps', 'manifest'];

/**
 * Environment variable names the framework, its adapters or the runtime use, which no module secret
 * may take: a module named `public` or `database` could otherwise read `PUBLIC_ORIGIN` or `DATABASE_PATH`.
 */
export const RESERVED_SECRET_IDS: readonly string[] = [
  'PUBLIC_ORIGIN',
  'HOUSEKEY_INSECURE_LOCAL',
  'DATABASE_PATH',
  'PORT',
  'HOST',
  'TRUSTED_PROXIES',
  'ASSETS_DIR',
  'LOCALE',
  'SETUP_CODE',
  'DB',
  'ASSETS',
  'NODE_ENV',
  'PATH',
  'HOME',
];
/** Name prefixes that belong to Housekey itself and to Node.js (`NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, …). */
export const RESERVED_SECRET_PREFIXES: readonly string[] = ['HOUSEKEY_', 'NODE_'];
const SECRET_ID_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/** Reads one environment variable for a module secret; `undefined` when it isn't set. */
export type SecretSource = (id: string) => string | undefined;

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
type Method = (typeof METHODS)[number];
const ROUTE_PATH = /^\/[^\s?#]*$/;

/** A module that failed validation; the message lists every problem. */
export class ModuleError extends Error {
  constructor(readonly problems: string[]) {
    super(`housekey: invalid module configuration:\n- ${problems.join('\n- ')}`);
    this.name = 'ModuleError';
  }
}

interface ModuleRoute {
  method: Method;
  /** Normalised: no trailing slash, `''` for the module root. */
  path: string;
  permission: string;
  handler: ModuleHandler;
}

export interface RegisteredModule {
  module: HousekeyModule;
  routes: ModuleRoute[];
}

function isLocalText(value: unknown): value is LocalText {
  if (typeof value === 'string') return value.trim() !== '';
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return typeof (value as { en?: unknown }).en === 'string' && entries.every(([, v]) => typeof v === 'string' && v.trim() !== '');
}

export function localText(text: LocalText, locale: string): string {
  return typeof text === 'string' ? text : (text[locale] ?? text.en);
}

function checkModule(module: HousekeyModule, problems: string[]): ModuleRoute[] {
  const where = `module "${String(module.id)}"`;
  const fail = (message: string) => problems.push(`${where}: ${message}`);
  if (typeof module.id !== 'string' || !MODULE_ID_PATTERN.test(module.id)) {
    fail('the id must match ^[a-z][a-z0-9]{1,31}$ (lower-case letters and digits, no dash)');
    return [];
  }
  if (RESERVED_MODULE_IDS.includes(module.id)) fail(`"${module.id}" is reserved by the framework`);
  if (module.name !== undefined && !isLocalText(module.name)) fail('name must be a non-empty string or { en: "…", … }');

  const declared = new Set<string>();
  for (const permission of Array.isArray(module.permissions) ? module.permissions : []) {
    const id = permission?.id;
    if (typeof id !== 'string' || !PERMISSION_PATTERN.test(id)) fail(`permission "${String(id)}" is not a valid permission id`);
    else if (!id.startsWith(`${module.id}.`)) fail(`permission "${id}" must start with "${module.id}."`);
    else if (declared.has(id)) fail(`permission "${id}" is declared twice`);
    else declared.add(id);
    if (!isLocalText(permission?.description)) fail(`permission "${String(id)}" needs a description`);
    if (permission?.label !== undefined && !isLocalText(permission.label)) fail(`permission "${String(id)}": label must be a non-empty string or { en: "…", … }`);
  }
  if (!Array.isArray(module.permissions)) fail('permissions must be a list');

  const secretPrefix = `${module.id.toUpperCase()}_`;
  const secretIds = new Set<string>();
  for (const secret of Array.isArray(module.secrets) ? module.secrets : []) {
    if (typeof secret !== 'object' || secret === null) {
      fail('each secret must be { id, description }');
      continue;
    }
    const id: unknown = secret.id;
    if (typeof id !== 'string' || !SECRET_ID_PATTERN.test(id)) fail(`secret "${String(id)}" must use upper-case letters, digits and _ only (for example ${secretPrefix}TOKEN)`);
    else if (!id.startsWith(secretPrefix) || id === secretPrefix) fail(`secret "${id}" must start with "${secretPrefix}" followed by a name`);
    else if (RESERVED_SECRET_PREFIXES.includes(secretPrefix)) fail(`module id "${module.id}" can't declare secrets: ${secretPrefix} names are reserved; rename the module`);
    else if (RESERVED_SECRET_IDS.includes(id) || RESERVED_SECRET_PREFIXES.some((p) => id.startsWith(p))) fail(`secret "${id}" is a name the framework or Node.js uses; choose another`);
    else if (secretIds.has(id)) fail(`secret "${id}" is declared twice`);
    else secretIds.add(id);
    if (!isLocalText(secret.description)) fail(`secret "${String(id)}" needs a description`);
  }
  if (module.secrets !== undefined && !Array.isArray(module.secrets)) fail('secrets must be a list');

  const migrationIds = new Set<string>();
  let previousId: string | null = null;
  for (const migration of Array.isArray(module.migrations) ? module.migrations : []) {
    const id = migration?.id;
    if (typeof id !== 'string' || !MODULE_MIGRATION_ID_PATTERN.test(id)) {
      fail(`migration id "${String(id)}" must match ^[0-9]{4}_[a-z0-9_]+$ (for example 0001_init)`);
      continue;
    }
    if (migrationIds.has(id)) fail(`migration "${id}" is listed twice`);
    else if (previousId !== null && id < previousId) fail(`migration "${id}" comes after "${previousId}": list migrations in ascending order`);
    migrationIds.add(id);
    previousId = id;
    if (typeof migration.sql !== 'string') {
      fail(`migration "${id}" has no SQL`);
      continue;
    }
    for (const problem of lintModuleMigrationSql(module.id, migration.sql)) fail(`migration "${id}": ${problem}`);
  }
  if (!Array.isArray(module.migrations)) fail('migrations must be a list');

  const routes: ModuleRoute[] = [];
  const seen = new Set<string>();
  const add = (method: Method) => (path: string, opts: RouteOptions, handler: ModuleHandler) => {
    const label = `${method.toUpperCase()} ${String(path)}`;
    if (typeof path !== 'string' || !ROUTE_PATH.test(path) || path.includes('//')) {
      fail(`route ${label}: the path must start with "/"`);
      return;
    }
    const normalised = path.replace(/\/+$/, '');
    const permission = opts?.permission;
    if (permission !== SIGNED_IN && !declared.has(permission)) {
      fail(`route ${label}: permission "${String(permission)}" is not declared by the module (or use "${SIGNED_IN}")`);
    }
    if (typeof handler !== 'function') fail(`route ${label}: the handler must be a function`);
    // /items/:id and /items/:itemId match the same requests.
    const key = `${method} ${normalised.replace(/:\w+/g, ':')}`;
    if (seen.has(key)) fail(`route ${label} is registered twice`);
    seen.add(key);
    routes.push({ method, path: normalised, permission, handler });
  };
  const router = Object.fromEntries(METHODS.map((m) => [m, add(m)])) as unknown as ModuleRouter;
  if (typeof module.routes !== 'function') fail('routes must be a function');
  else {
    try {
      module.routes(router);
    } catch (err) {
      fail(`routes() threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (module.remote !== undefined) checkRemote(module, fail, declared, secretIds, routes.length);
  checkLive(module, fail, declared);
  return routes;
}

/**
 * Checks every module once, at startup: ids, reserved ids, permission ids and prefixes, secret ids,
 * migration ids and SQL, the permission of every route, live topics, and a remote module's target and options. Throws a `ModuleError` that lists all problems.
 */
export function validateModules(modules: readonly HousekeyModule[]): RegisteredModule[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const registered: RegisteredModule[] = [];
  for (const module of modules) {
    if (!module || typeof module !== 'object') {
      problems.push('every entry in modules must be a module object');
      continue;
    }
    const routes = checkModule(module, problems);
    if (ids.has(module.id)) problems.push(`module "${module.id}" is registered twice`);
    ids.add(module.id);
    registered.push({ module, routes });
  }
  if (problems.length > 0) throw new ModuleError(problems);
  return registered;
}

/** Module migrations in registration order, recorded as `<moduleId>/<migration id>`. */
export function moduleMigrations(registered: readonly RegisteredModule[]): Migration[] {
  return registered.flatMap(({ module }) => module.migrations.map((m) => ({ id: `${module.id}/${m.id}`, sql: m.sql })));
}

/** Each module's own secrets, read once; a module never gets the environment itself. */
export interface ModuleSecrets {
  /** By module id: the declared secrets that are set, frozen. */
  values: ReadonlyMap<string, Readonly<Record<string, string>>>;
  /** By module id: the declared secrets that are not set. Such a module answers 503. */
  missing: ReadonlyMap<string, readonly string[]>;
}

/**
 * Copies each module's declared secrets from `source` into a frozen object of its own. An empty or
 * whitespace-only value counts as not set (an empty deploy-form field or Compose variable gives an
 * empty string); any other value is kept exactly as given.
 */
export function readModuleSecrets(registered: readonly RegisteredModule[], source: SecretSource | undefined): ModuleSecrets {
  const values = new Map<string, Readonly<Record<string, string>>>();
  const missing = new Map<string, readonly string[]>();
  for (const { module } of registered) {
    const own: Record<string, string> = {};
    const unset: string[] = [];
    for (const { id } of module.secrets ?? []) {
      const value = source?.(id);
      if (typeof value === 'string' && value.trim() !== '') own[id] = value;
      else unset.push(id);
    }
    values.set(module.id, Object.freeze(own));
    if (unset.length > 0) missing.set(module.id, unset);
  }
  return { values, missing };
}

/** Logs one line per module with a missing secret, naming the ids, never a value. */
export function logMissingSecrets(secrets: ModuleSecrets): void {
  for (const [id, unset] of secrets.missing) {
    const one = unset.length === 1;
    console.error(
      `housekey: module "${id}" is not configured: ${one ? 'secret' : 'secrets'} ${unset.join(', ')} ${one ? 'is' : 'are'} not set (or empty), so its routes answer 503 module_unconfigured; set ${one ? 'it as a Worker secret or environment variable' : 'them as Worker secrets or environment variables'} and restart or redeploy (the admin section lists them under Roles)`,
    );
  }
}

/**
 * The error as log text (message, stack and one level of `cause`) with every given value replaced;
 * the caller passes the secret values also trimmed and JSON-escaped. For a module with secrets the
 * error is always logged as text, never as an object, whose other properties the console would print too.
 */
function redact(err: unknown, values: readonly string[]): unknown {
  if (values.length === 0) return err;
  let text: string;
  if (err instanceof Error) text = `${err.stack ?? `${err.name}: ${err.message}`}${err.cause === undefined ? '' : `\ncause: ${asText(err.cause)}`}`;
  else text = asText(err);
  return values.reduce((out, value) => out.split(value).join('[redacted]'), text);
}

/** The values to replace in a module's log lines: each secret as given, trimmed and JSON-escaped, longest first. */
export function secretRedactions(own: Readonly<Record<string, string>>): string[] {
  // Longest first, so a value inside a longer one never leaves part of the longer one behind.
  return [...new Set(Object.values(own).flatMap((v) => [v, v.trim(), JSON.stringify(v).slice(1, -1)]))]
    .filter((v) => v !== '')
    .sort((a, b) => b.length - a.length);
}

function asText(value: unknown): string {
  if (value instanceof Error) return value.stack ?? String(value);
  if (typeof value !== 'object' || value === null) return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export interface ModuleSummary {
  id: string;
  name: string;
  permissions: { id: string; label: string; description: string }[];
  /** The declared secrets and whether each is set; never a value. */
  secrets: { id: string; description: string; set: boolean }[];
}

/** Modules, their declared permissions and whether their secrets are set, in the instance locale, for the admin section. */
export function describeModules(registered: readonly RegisteredModule[], locale: string, secrets: ModuleSecrets): ModuleSummary[] {
  return registered.map(({ module }) => {
    const unset = secrets.missing.get(module.id) ?? [];
    return {
      id: module.id,
      name: module.name === undefined ? module.id : localText(module.name, locale),
      permissions: module.permissions.map((p) => ({
        id: p.id,
        label: p.label === undefined ? p.id : localText(p.label, locale),
        description: localText(p.description, locale),
      })),
      secrets: (module.secrets ?? []).map((s) => ({ id: s.id, description: localText(s.description, locale), set: !unset.includes(s.id) })),
    };
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

/**
 * Mounts module routes at `/api/<id>`. Each route first resolves the session and checks its
 * permission against the person the request acts for (401 or 403 before the handler runs), then
 * answers 503 `module_unconfigured` while one of the module's secrets is not set; in that order,
 * only people who may use the module learn that it isn't configured.
 * Trailing slashes don't matter; HEAD is answered by the GET handler; the Origin check and the
 * view-as read-only rule already ran in the framework middleware. An error a handler throws is
 * answered with 500 `internal` and logged with the module's secret values replaced.
 */
export function registerModuleRoutes(app: HousekeyApp, deps: CoreDeps, registered: readonly RegisteredModule[], secrets: ModuleSecrets): void {
  for (const { module, routes } of registered) {
    const ownSecrets: Readonly<Record<string, string>> = secrets.values.get(module.id) ?? Object.freeze({});
    const unconfigured = secrets.missing.has(module.id);
    const redactions = secretRedactions(ownSecrets);
    for (const route of routes) {
      const base = `/api/${module.id}${route.path}`;
      const handler = async (c: Context<HkEnv>) => {
        const result = await deps.auth(c);
        if (result.status === 'none') return errorResponse('unauthenticated');
        if (result.status === 'revoked') return errorResponse('revoked');
        const viewed = viewedPerson(result);
        if (route.permission !== SIGNED_IN && !viewed.permissions.includes(route.permission)) return errorResponse('forbidden');
        if (unconfigured) return errorResponse('module_unconfigured');
        const request = c.req.raw;
        const ctx: ModuleContext = {
          request,
          url: new URL(request.url),
          params: c.req.param() as Record<string, string>,
          person: { id: viewed.person.id, name: viewed.person.name, permissions: [...viewed.permissions], settings: viewed.person.settings },
          viewAs: result.readOnly,
          db: deps.svc.db,
          secrets: ownSecrets,
          clientIp: c.env.platform.clientIp,
          publish: livePublisher(module, c.env.platform.live, (promise) => c.env.platform.waitUntil(promise), result.readOnly),
          waitUntil: (promise) =>
            c.env.platform.waitUntil(
              redactions.length === 0
                ? promise
                : promise.catch((err: unknown) => console.error(`housekey: module ${module.id}: background task failed`, redact(loggable(err), redactions))),
            ),
          readJson: <T>(opts: { maxBytes?: number } = {}) => {
            const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BODY_BYTES;
            if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new TypeError('maxBytes must be a positive integer');
            return readJsonBody<T>(request, maxBytes);
          },
          json: jsonResponse,
          error: (status, code, message, options) => jsonError(status, code, message, {}, options?.reason),
        };
        let response: Response;
        try {
          response = await route.handler(ctx);
        } catch (err) {
          // Framework errors keep their status (readJson's 400, 413 and 415) and carry framework-written messages.
          if (err instanceof HkHttpError || err instanceof ValidationError || err instanceof SingleAdminError) throw err;
          console.error(`housekey: module ${module.id}: ${route.method.toUpperCase()} ${route.path || '/'} failed`, redact(loggable(err), redactions));
          return errorResponse('internal');
        }
        if (!(response instanceof Response)) {
          throw new Error(`module ${module.id}: ${route.method.toUpperCase()} ${route.path || '/'} did not return a Response`);
        }
        return response;
      };
      app.on(route.method.toUpperCase(), [base, `${base}/`], handler);
    }
  }
}

/**
 * Creates the live hub for an adapter: checks the modules, reads their secrets (a module with a
 * secret that isn't set gets no running source) and logs source errors with the module's secrets replaced.
 */
export function createLiveHub(options: CreateLiveHubOptions): LiveHub {
  const registered = validateModules(options.modules);
  const secrets = readModuleSecrets(registered, options.secrets);
  return new LiveHub({
    modules: registered.map(({ module }) => module),
    secrets: secrets.values,
    unconfigured: new Set(secrets.missing.keys()),
    db: options.db,
    redactor: (moduleId) => {
      const values = secretRedactions(secrets.values.get(moduleId) ?? {});
      return (err) => redact(loggable(err), values);
    },
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.timers ? { timers: options.timers } : {}),
    ...(options.checkSessions ? { checkSessions: options.checkSessions } : {}),
    ...(options.resetMarginMs !== undefined ? { resetMarginMs: options.resetMarginMs } : {}),
  });
}
