import type { Context } from 'hono';
import { viewedPerson, type CoreDeps, type HkEnv, type HousekeyApp } from './app';
import type { HkDb } from './db';
import { readJsonBody, DEFAULT_MAX_BODY_BYTES } from './http/body';
import { errorResponse, jsonError } from './http/errors';
import { lintModuleMigrationSql } from './migration-lint';
import type { Migration } from './migrator';
import { PERMISSION_PATTERN } from './services/permissions';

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

/** Server code added to Housekey: API routes under `/api/<id>`, own tables and own permissions. */
export interface HousekeyModule {
  /** `^[a-z][a-z0-9]{1,31}$` (no dash: it is also the table prefix), not a reserved id. */
  id: string;
  /** Name shown in the admin role editor; the id when absent. */
  name?: LocalText;
  permissions: readonly ModulePermission[];
  /** Ordered and forward-only; applied after the framework's own migrations. */
  migrations: readonly ModuleMigration[];
  routes(router: ModuleRouter): void;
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
  /** Keeps work running after the response has been sent. */
  waitUntil(promise: Promise<unknown>): void;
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
  return routes;
}

/**
 * Checks every module once, at startup: ids, reserved ids, permission ids and prefixes, migration
 * ids and SQL, and the permission of every route. Throws a `ModuleError` that lists all problems.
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

export interface ModuleSummary {
  id: string;
  name: string;
  permissions: { id: string; label: string; description: string }[];
}

/** Modules and their declared permissions in the instance locale, for the admin role editor. */
export function describeModules(registered: readonly RegisteredModule[], locale: string): ModuleSummary[] {
  return registered.map(({ module }) => ({
    id: module.id,
    name: module.name === undefined ? module.id : localText(module.name, locale),
    permissions: module.permissions.map((p) => ({
      id: p.id,
      label: p.label === undefined ? p.id : localText(p.label, locale),
      description: localText(p.description, locale),
    })),
  }));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

/**
 * Mounts module routes at `/api/<id>`. Each route first resolves the session and checks its
 * permission against the person the request acts for (401 or 403 before the handler runs).
 * Trailing slashes don't matter; HEAD is answered by the GET handler; the Origin check and the
 * view-as read-only rule already ran in the framework middleware.
 */
export function registerModuleRoutes(app: HousekeyApp, deps: CoreDeps, registered: readonly RegisteredModule[]): void {
  for (const { module, routes } of registered) {
    for (const route of routes) {
      const base = `/api/${module.id}${route.path}`;
      const handler = async (c: Context<HkEnv>) => {
        const result = await deps.auth(c);
        if (result.status === 'none') return errorResponse('unauthenticated');
        if (result.status === 'revoked') return errorResponse('revoked');
        const viewed = viewedPerson(result);
        if (route.permission !== SIGNED_IN && !viewed.permissions.includes(route.permission)) return errorResponse('forbidden');
        const request = c.req.raw;
        const ctx: ModuleContext = {
          request,
          url: new URL(request.url),
          params: c.req.param() as Record<string, string>,
          person: { id: viewed.person.id, name: viewed.person.name, permissions: [...viewed.permissions], settings: viewed.person.settings },
          viewAs: result.readOnly,
          db: deps.svc.db,
          waitUntil: (promise) => c.env.platform.waitUntil(promise),
          readJson: <T>(opts: { maxBytes?: number } = {}) => {
            const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BODY_BYTES;
            if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new TypeError('maxBytes must be a positive integer');
            return readJsonBody<T>(request, maxBytes);
          },
          json: jsonResponse,
          error: (status, code, message, options) => jsonError(status, code, message, {}, options?.reason),
        };
        const response = await route.handler(ctx);
        if (!(response instanceof Response)) {
          throw new Error(`module ${module.id}: ${route.method.toUpperCase()} ${route.path || '/'} did not return a Response`);
        }
        return response;
      };
      app.on(route.method.toUpperCase(), [base, `${base}/`], handler);
    }
  }
}
