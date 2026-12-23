import { Hono, type Context } from 'hono';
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
import { secretsEqual } from './crypto.js';
import { checkJobs, type ModuleJob } from './jobs.js';
import { Notifier, notifier, pushBudget, type Notify } from './notify.js';
import { pushTransportOf } from './push.js';
import { AppRegistry } from './apps.js';
import { defaultRandom } from './crypto.js';
import { claimRate, ipBucket, readRates, retryAfterSeconds } from './services/rate.js';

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
  /**
   * While an optional secret is not set, only the routes it guards answer 503 `module_unconfigured`;
   * the module's other routes and jobs keep working, and `c.secrets` simply lacks it. A missing
   * secret that isn't optional makes the whole module answer 503.
   */
  optional?: boolean;
}

/**
 * The type of `c.secrets` for a module made with `defineModule`: each declared id, `string` for a
 * required secret and `string | undefined` for an optional one.
 */
export type SecretValues<S extends readonly ModuleSecret[]> = {
  readonly [K in S[number] as K extends { optional: true } ? never : K['id']]: string;
} & {
  readonly [K in S[number] as K extends { optional: true } ? K['id'] : never]?: string;
};

type AnySecrets = Readonly<Record<string, string>>;

/**
 * Server code added to Housekey: API routes under `/api/<id>`, own tables and own permissions.
 * Declare it with `defineModule({ … })` to have `c.secrets` typed by the secrets it declares.
 */
export interface HousekeyModule<S extends readonly ModuleSecret[] = readonly ModuleSecret[]> {
  /** `^[a-z][a-z0-9]{1,31}$` (no dash: it is also the table prefix), not a reserved id. */
  id: string;
  /** Name shown in the admin role editor; the id when absent. */
  name?: LocalText;
  permissions: readonly ModulePermission[];
  /** Ordered and forward-only; applied after the framework's own migrations. */
  migrations: readonly ModuleMigration[];
  /**
   * Values the module reads from the deployment's environment, available as `c.secrets`. While one
   * that isn't `optional` is not set (or empty), every route of the module answers 503
   * `module_unconfigured` and its jobs don't run; the rest of the instance keeps working.
   */
  secrets?: S;
  routes(router: ModuleRouter<SecretValues<S>>): void;
  /** Code that runs on its own every few minutes or daily at a set time; see `ModuleJob`. */
  jobs?: readonly ModuleJob<SecretValues<S>>[];
  /** Topics browsers can subscribe to, and optionally a source that publishes to them while someone does. */
  live?: ModuleLive;
  /**
   * Set by `remoteModule()`: requests to `/api/<id>/…` are forwarded to a separate service
   * instead of handled by routes.
   */
  remote?: RemoteConfig;
}

/**
 * Declares a module, inferring its secrets so that `c.secrets` (and a job's `ctx.secrets`) knows each
 * id: `string` for a required secret, `string | undefined` for an optional one. Returns the module as given.
 */
export function defineModule<const S extends readonly ModuleSecret[] = readonly []>(module: HousekeyModule<S>): HousekeyModule<S> {
  return module;
}

export type ModuleHandler<Secrets = AnySecrets> = (c: ModuleContext<Secrets>) => Response | Promise<Response>;
export type SecretRouteHandler<Secrets = AnySecrets> = (c: SecretRouteContext<Secrets>) => Response | Promise<Response>;

/**
 * Who may call a route: people with a permission the module declared (`"signed-in"` for anyone with
 * a valid session), or another system that sends one of the module's secrets as
 * `Authorization: Bearer <value>`. Every route has exactly one of the two.
 */
export type RouteOptions = { permission: string; secret?: never } | { secret: string; permission?: never };

/**
 * Registers routes. Paths use Hono syntax (`/:id`) relative to `/api/<moduleId>`; the module root is `/`.
 * With `{ permission }` the handler gets a `ModuleContext` (the signed-in person); with `{ secret }`
 * a `SecretRouteContext` (no person).
 */
export interface ModuleRouter<Secrets = AnySecrets> {
  get(path: string, opts: { permission: string }, handler: ModuleHandler<Secrets>): void;
  get(path: string, opts: { secret: keyof Secrets & string }, handler: SecretRouteHandler<Secrets>): void;
  post(path: string, opts: { permission: string }, handler: ModuleHandler<Secrets>): void;
  post(path: string, opts: { secret: keyof Secrets & string }, handler: SecretRouteHandler<Secrets>): void;
  put(path: string, opts: { permission: string }, handler: ModuleHandler<Secrets>): void;
  put(path: string, opts: { secret: keyof Secrets & string }, handler: SecretRouteHandler<Secrets>): void;
  patch(path: string, opts: { permission: string }, handler: ModuleHandler<Secrets>): void;
  patch(path: string, opts: { secret: keyof Secrets & string }, handler: SecretRouteHandler<Secrets>): void;
  delete(path: string, opts: { permission: string }, handler: ModuleHandler<Secrets>): void;
  delete(path: string, opts: { secret: keyof Secrets & string }, handler: SecretRouteHandler<Secrets>): void;
}

/** The person a module request acts for: the signed-in person, or the person an admin views as. */
export interface ModulePerson {
  id: string;
  name: string;
  permissions: string[];
  settings: Record<string, unknown>;
}

/**
 * The context of a route guarded by a secret (`{ secret }`): called by another system, so there is
 * no person and no session. `publish` reaches everyone subscribed who holds the topic's permission.
 * Routes for signed-in people get all of this too (`ModuleContext`).
 */
export interface SecretRouteContext<Secrets = AnySecrets> {
  request: Request;
  url: URL;
  /** Route parameters, decoded. */
  params: Record<string, string>;
  db: HkDb;
  /**
   * This module's declared secrets by id, frozen. Every required secret is in it: while one is not
   * set, the framework answers 503 `module_unconfigured` before the handler runs. An optional secret
   * that is not set is absent. Never put a value in a response or a log message.
   */
  secrets: Secrets;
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
   * as someone. Throws a `TypeError` for an undeclared topic or a malformed `to`; data that isn't
   * JSON or is over 64 KB as JSON is logged and dropped.
   */
  publish(topic: string, data: unknown, options?: { to?: readonly string[] }): void;
  /**
   * Sends a notification to the phones and computers of people who turned notifications on: by
   * `to.permissions` (declared by this module) and/or `to.people`. Runs through `waitUntil`, so the
   * response needn't wait; await it for `{ sent, dropped }`. Best effort, at most 30 per person per
   * module per hour. Does nothing while an admin views as someone. Throws a `TypeError` for wrong
   * options (see `NotifyOptions`).
   */
  notify: Notify;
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

/** The context of a route for signed-in people (`{ permission }`). */
export interface ModuleContext<Secrets = AnySecrets> extends SecretRouteContext<Secrets> {
  person: ModulePerson;
  /**
   * True while an admin views the app as this person. The framework then refuses every method but
   * GET and HEAD before the handler runs, so GET handlers must never write.
   */
  viewAs: boolean;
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
  'TIMEZONE',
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

type ModuleRoute = {
  method: Method;
  /** Normalised: no trailing slash, `''` for the module root. */
  path: string;
} & ({ permission: string; handler: ModuleHandler } | { secret: string; handler: SecretRouteHandler });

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
    if (secret.optional !== undefined && typeof secret.optional !== 'boolean') fail(`secret "${String(id)}": optional must be true or false`);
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
  const add = (method: Method) => (path: string, opts: RouteOptions, handler: ModuleHandler | SecretRouteHandler) => {
    const label = `${method.toUpperCase()} ${String(path)}`;
    if (typeof path !== 'string' || !ROUTE_PATH.test(path) || path.includes('//')) {
      fail(`route ${label}: the path must start with "/"`);
      return;
    }
    const normalised = path.replace(/\/+$/, '');
    const hasPermission = opts?.permission !== undefined;
    const hasSecret = opts?.secret !== undefined;
    if (hasPermission === hasSecret) {
      fail(`route ${label}: give exactly one of { permission } (people who are signed in) or { secret } (another system with a secret)`);
      return;
    }
    if (typeof handler !== 'function') fail(`route ${label}: the handler must be a function`);
    // /items/:id and /items/:itemId match the same requests.
    const key = `${method} ${normalised.replace(/:\w+/g, ':')}`;
    if (seen.has(key)) fail(`route ${label} is registered twice`);
    seen.add(key);
    if (hasSecret) {
      const secret = opts.secret;
      if (!secretIds.has(secret as string)) fail(`route ${label}: secret "${String(secret)}" is not one of the module's secrets`);
      routes.push({ method, path: normalised, secret: secret as string, handler: handler as SecretRouteHandler });
    } else {
      const permission = opts.permission;
      if (permission !== SIGNED_IN && !declared.has(permission as string)) {
        fail(`route ${label}: permission "${String(permission)}" is not declared by the module (or use "${SIGNED_IN}")`);
      }
      routes.push({ method, path: normalised, permission: permission as string, handler: handler as ModuleHandler });
    }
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
  if (module.remote !== undefined) {
    checkRemote(module, fail, declared, secretIds, routes.length);
    if (module.jobs !== undefined) fail('a remote module has no jobs: its service runs its own schedule');
    if ((module.secrets ?? []).some((secret) => secret?.optional === true)) fail('a remote module\'s target secret can\'t be optional');
  }
  checkLive(module, fail, declared);
  checkJobs(module, fail);
  return routes;
}

/**
 * Checks every module once, at startup: ids, reserved ids, permission ids and prefixes, secret ids,
 * migration ids and SQL, the permission or secret of every route, live topics, jobs, and a remote
 * module's target and options. Throws a `ModuleError` that lists all problems. The result is reused
 * for the same list, so neither the list nor its modules may change after they are validated.
 */
export function validateModules(modules: readonly HousekeyModule[]): RegisteredModule[] {
  // An adapter checks the list when its entry loads and the core checks it again when it is built;
  // the result for the same modules is the same, so the second check reuses the first.
  const checked = validated.get(modules);
  if (checked && checked.length === modules.length && checked.every((r, i) => r.module === modules[i])) return [...checked];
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
  validated.set(modules, registered);
  return [...registered];
}

const validated = new WeakMap<readonly HousekeyModule[], readonly RegisteredModule[]>();

/** Module migrations in registration order, recorded as `<moduleId>/<migration id>`. */
export function moduleMigrations(registered: readonly RegisteredModule[]): Migration[] {
  return registered.flatMap(({ module }) => module.migrations.map((m) => ({ id: `${module.id}/${m.id}`, sql: m.sql })));
}

/** The shortest value a secret that guards a route may have; a shorter one counts as not set. */
export const SECRET_ROUTE_MIN_LENGTH = 32;

/** Each module's own secrets, read once; a module never gets the environment itself. */
export interface ModuleSecrets {
  /** By module id: the declared secrets that are set, frozen. */
  values: ReadonlyMap<string, Readonly<Record<string, string>>>;
  /** By module id: the required secrets that are not set. Such a module answers 503 and runs no jobs. */
  missing: ReadonlyMap<string, readonly string[]>;
  /** By module id: secrets that guard a route and were given a value too short to count. */
  tooShort: ReadonlyMap<string, readonly string[]>;
}

/**
 * Copies each module's declared secrets from `source` into a frozen object of its own. An empty or
 * whitespace-only value counts as not set (an empty deploy-form field or Compose variable gives an
 * empty string). A secret that guards a route is trimmed (a bearer value arrives trimmed) and
 * counts as not set under 32 characters; any other value is kept exactly as given.
 */
export function readModuleSecrets(registered: readonly RegisteredModule[], source: SecretSource | undefined): ModuleSecrets {
  const values = new Map<string, Readonly<Record<string, string>>>();
  const missing = new Map<string, readonly string[]>();
  const tooShort = new Map<string, readonly string[]>();
  for (const { module, routes } of registered) {
    const guards = new Set(routes.flatMap((route) => ('secret' in route ? [route.secret] : [])));
    const own: Record<string, string> = {};
    const unset: string[] = [];
    const short: string[] = [];
    for (const { id, optional } of module.secrets ?? []) {
      const raw = source?.(id);
      const value = typeof raw === 'string' && guards.has(id) ? raw.trim() : raw;
      const given = typeof value === 'string' && value.trim() !== '';
      if (given && guards.has(id) && value.length < SECRET_ROUTE_MIN_LENGTH) short.push(id);
      else if (given) {
        own[id] = value;
        continue;
      }
      if (optional !== true) unset.push(id);
    }
    values.set(module.id, Object.freeze(own));
    if (unset.length > 0) missing.set(module.id, unset);
    if (short.length > 0) tooShort.set(module.id, short);
  }
  return { values, missing, tooShort };
}

/**
 * Logs one line per module with a missing required secret and one per too short secret, naming the
 * ids, never a value. An optional secret that is left empty is logged by the first request it turns away.
 */
export function logMissingSecrets(secrets: ModuleSecrets): void {
  const notGiven = (id: string, ids: readonly string[]) => ids.filter((secret) => !secrets.tooShort.get(id)?.includes(secret));
  for (const [id, short] of secrets.tooShort) {
    for (const secret of short) {
      console.error(
        `housekey: module "${id}": secret ${secret} is shorter than ${SECRET_ROUTE_MIN_LENGTH} characters, so it counts as not set; it guards routes other systems call, so use a long random value (for example the output of \`openssl rand -hex 32\`)`,
      );
    }
  }
  for (const [id, all] of secrets.missing) {
    const unset = notGiven(id, all);
    if (unset.length === 0) {
      console.error(`housekey: module "${id}" is not configured until the secrets above are long enough, so its routes answer 503 module_unconfigured`);
      continue;
    }
    const one = unset.length === 1;
    console.error(
      `housekey: module "${id}" is not configured: ${one ? 'secret' : 'secrets'} ${unset.join(', ')} ${one ? 'is' : 'are'} not set (or empty), so its routes answer 503 module_unconfigured; set ${one ? 'it as a Worker secret or environment variable' : 'them as Worker secrets or environment variables'} and restart or redeploy (the admin section lists them under House settings)`,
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
  /** The declared secrets and whether each is set (`tooShort`: given, but too short to count); never a value. */
  secrets: { id: string; description: string; set: boolean; optional: boolean; tooShort: boolean }[];
}

/** Modules, their declared permissions and whether their secrets are set, in the instance locale, for the admin section. */
export function describeModules(registered: readonly RegisteredModule[], locale: string, secrets: ModuleSecrets): ModuleSummary[] {
  return registered.map(({ module }) => {
    const own = secrets.values.get(module.id) ?? {};
    const short = secrets.tooShort.get(module.id) ?? [];
    return {
      id: module.id,
      name: module.name === undefined ? module.id : localText(module.name, locale),
      permissions: module.permissions.map((p) => ({
        id: p.id,
        label: p.label === undefined ? p.id : localText(p.label, locale),
        description: localText(p.description, locale),
      })),
      secrets: (module.secrets ?? []).map((s) => ({
        id: s.id,
        description: localText(s.description, locale),
        set: Object.hasOwn(own, s.id),
        optional: s.optional === true,
        tooShort: short.includes(s.id),
      })),
    };
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

/** Wrong bearer values per client address and secret before the routes it guards answer 429, and the window they are counted in. */
export const SECRET_ROUTE_FAILURE_LIMIT = 10;
export const SECRET_ROUTE_FAILURE_WINDOW_MS = 10 * 60_000;

function bearerValue(request: Request): string | null {
  const match = /^Bearer +(.+)$/i.exec(request.headers.get('Authorization') ?? '');
  return match ? match[1]! : null;
}

/** Logs a module's error with its secret values replaced. */
export function moduleRedactor(own: Readonly<Record<string, string>>): (err: unknown) => unknown {
  const values = secretRedactions(own);
  return (err) => redact(loggable(err), values);
}

/**
 * Whether a request is for a module route guarded by a secret. Such a request carries no cookie the
 * browser added on its own, so the framework skips the Origin check and the view-as rule for it.
 * Routes are matched in registration order, as the app itself matches them.
 */
export function secretRouteMatcher(registered: readonly RegisteredModule[]): (request: Request) => Promise<boolean> {
  const guarding = registered.filter(({ routes }) => routes.some((route) => 'secret' in route)).map(({ module }) => `/api/${module.id}`);
  if (guarding.length === 0) return async () => false;
  let router: Hono | null = null;
  const build = (): Hono => {
    const built = new Hono();
    for (const { module, routes } of registered) {
      for (const route of routes) {
        const base = `/api/${module.id}${route.path}`;
        const status = 'secret' in route ? 200 : 204;
        built.on(route.method.toUpperCase(), [base, `${base}/`], () => new Response(null, { status }));
      }
    }
    return built;
  };
  const methods = new Set(['GET', 'HEAD', ...METHODS.map((m) => m.toUpperCase())]);
  return async (request) => {
    // Other methods (TRACE, CONNECT, …) never reach a module route, and some can't even make a Request.
    if (!methods.has(request.method.toUpperCase())) return false;
    // Most API requests are outside the modules with guarded routes; they skip the router. A path with
    // percent escapes goes to the router, which decodes it as the app's router does.
    const path = new URL(request.url).pathname;
    if (!path.includes('%') && !guarding.some((base) => path === base || path.startsWith(`${base}/`))) return false;
    router ??= build();
    return (await router.fetch(new Request(request.url, { method: request.method }))).status === 200;
  };
}

/**
 * Mounts module routes at `/api/<id>`. A route for signed-in people first resolves the session and
 * checks its permission against the person the request acts for (401 or 403 before the handler
 * runs), then answers 503 `module_unconfigured` while one of the module's secrets is not set; in that
 * order, only people who may use the module learn that it isn't configured. A route guarded by a
 * secret answers 503 while that secret (or a required one) is not set, 429 once its client address
 * sent 10 wrong values for that secret in 10 minutes (even for the right value, until the window
 * ends), and 401 for a missing or wrong bearer value (only a wrong one counts); it never reads the
 * session cookie.
 * Trailing slashes don't matter; HEAD is answered by the GET handler; the Origin check and the
 * view-as read-only rule already ran in the framework middleware. An error a handler throws is
 * answered with 500 `internal` and logged with the module's secret values replaced.
 */
export function registerModuleRoutes(app: HousekeyApp, deps: CoreDeps, registered: readonly RegisteredModule[], secrets: ModuleSecrets): void {
  const { svc } = deps;
  const reportedUnset = new Set<string>();
  for (const { module, routes } of registered) {
    const ownSecrets: Readonly<Record<string, string>> = secrets.values.get(module.id) ?? Object.freeze({});
    const unconfigured = secrets.missing.has(module.id);
    const redactions = secretRedactions(ownSecrets);
    const requestContext = (c: Context<HkEnv>, readOnly: boolean): SecretRouteContext => {
      const request = c.req.raw;
      const budget = pushBudget(c.env.platform.pushDeviceLimit);
      return {
        request,
        url: new URL(request.url),
        params: c.req.param() as Record<string, string>,
        db: svc.db,
        secrets: ownSecrets,
        clientIp: c.env.platform.clientIp,
        publish: livePublisher(module, c.env.platform.live, (promise) => c.env.platform.waitUntil(promise), readOnly),
        notify: notifier(module, deps.notifier, {
          skip: readOnly,
          schedule: (promise) => c.env.platform.waitUntil(promise),
          budget,
        }),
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
    };
    const answer = async (route: ModuleRoute, run: () => Response | Promise<Response>): Promise<Response> => {
      let response: Response;
      try {
        response = await run();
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
    for (const route of routes) {
      const base = `/api/${module.id}${route.path}`;
      let handler: (c: Context<HkEnv>) => Promise<Response>;
      if ('secret' in route) {
        const expected = ownSecrets[route.secret];
        const where = `${route.method.toUpperCase()} ${base}`;
        let lastRefusalLog = Number.NEGATIVE_INFINITY;
        const refuse = (reason: string): Response => {
          const now = svc.clock();
          if (now - lastRefusalLog >= 60_000) {
            lastRefusalLog = now;
            console.warn(`housekey: module "${module.id}": ${where} refused: ${reason} (logged at most once a minute)`);
          }
          return errorResponse('unauthenticated', 'Send the secret as Authorization: Bearer <value>', { 'WWW-Authenticate': 'Bearer' });
        };
        const locked = (retryAfter: number): Response =>
          errorResponse('rate_limited', 'Too many wrong values from this address; try again after Retry-After seconds', {
            'Retry-After': String(retryAfter),
          });
        // A missing required or too short secret was logged at startup. An optional one is often left
        // empty on purpose, and Workers start isolates many times an hour, so it is logged only when a
        // caller is turned away for it, once per isolate.
        const reportUnset =
          !unconfigured && expected === undefined && !secrets.tooShort.get(module.id)?.includes(route.secret)
            ? () => {
                const key = `${module.id}/${route.secret}`;
                if (reportedUnset.has(key)) return;
                reportedUnset.add(key);
                console.warn(
                  `housekey: module "${module.id}": ${where} answered 503 module_unconfigured: optional secret ${route.secret} is not set, and the routes it guards answer 503 until it is (the admin section lists it under House settings)`,
                );
              }
            : null;
        handler = async (c) => {
          if (unconfigured || expected === undefined) {
            reportUnset?.();
            return errorResponse('module_unconfigured');
          }
          const presented = bearerValue(c.req.raw);
          // A request without a bearer value is no guess at the secret, so it doesn't count toward the lockout.
          if (presented === null) return refuse('no Authorization: Bearer header');
          const bucket = (await deps.key.hmacHex(`ip:${ipBucket(c.env.platform.clientIp)}`)).slice(0, 32);
          const key = `secret-route:${module.id}/${route.secret}:${bucket}`;
          const failures = (await readRates(svc, [key], SECRET_ROUTE_FAILURE_WINDOW_MS)).get(key);
          if (failures && failures.count >= SECRET_ROUTE_FAILURE_LIMIT) {
            return locked(retryAfterSeconds(svc, failures.windowStart, SECRET_ROUTE_FAILURE_WINDOW_MS));
          }
          if (!(await secretsEqual(presented, expected))) {
            const claim = await claimRate(svc, key, SECRET_ROUTE_FAILURE_LIMIT, SECRET_ROUTE_FAILURE_WINDOW_MS);
            if (!claim.ok) return locked(claim.retryAfter);
            if (claim.count === SECRET_ROUTE_FAILURE_LIMIT) {
              const until = new Date(claim.windowStart + SECRET_ROUTE_FAILURE_WINDOW_MS).toISOString();
              console.warn(
                `housekey: module "${module.id}": an address sent ${SECRET_ROUTE_FAILURE_LIMIT} wrong values for secret ${route.secret}, so the routes it guards refuse that address until ${until}, even with the right value; a caller still sending an old value is the usual cause`,
              );
            }
            return refuse('wrong value');
          }
          const ctx = requestContext(c, false);
          return answer(route, () => route.handler(ctx));
        };
      } else {
        handler = async (c) => {
          const result = await deps.auth(c);
          if (result.status === 'none') return errorResponse('unauthenticated');
          if (result.status === 'revoked') return errorResponse('revoked');
          const viewed = viewedPerson(result);
          if (route.permission !== SIGNED_IN && !viewed.permissions.includes(route.permission)) return errorResponse('forbidden');
          if (unconfigured) return errorResponse('module_unconfigured');
          const ctx: ModuleContext = {
            ...requestContext(c, result.readOnly),
            person: { id: viewed.person.id, name: viewed.person.name, permissions: [...viewed.permissions], settings: viewed.person.settings },
            viewAs: result.readOnly,
          };
          return answer(route, () => route.handler(ctx));
        };
      }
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
  const clock = options.clock ?? Date.now;
  return new LiveHub({
    notifier: new Notifier({ svc: { db: options.db, clock, random: defaultRandom }, registry: new AppRegistry(options.apps ?? []), transport: pushTransportOf(options) }),
    ...(options.pushDeviceLimit !== undefined ? { pushDeviceLimit: options.pushDeviceLimit } : {}),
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
