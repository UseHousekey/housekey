import { Hono, type Context } from 'hono';
import { defaultRandom, type RandomBytes } from './crypto';
import type { HkDb } from './db';
import { errorResponse, HkHttpError, jsonError } from './http/errors';
import { clearSessionCookie, readSessionToken, sessionCookie } from './http/cookie';
import { applyApiHeaders, rewrap } from './http/headers';
import { isOriginAllowed } from './http/origin';
import { createMigrationGate, migrate, MigrationError } from './migrator';
import { coreMigrations } from './migrations.generated';
import { resolveLocale, translator } from './i18n';
import { errorPage, gonePage, isInAppBrowser, joinPage, noAppPage, notFoundPage, setupPlaceholderPage, welcomePage } from './pages';
import type { ServiceContext } from './services/context';
import { findValidInvite, redeemInvite } from './services/invites';
import { lookupSession, renewSessionIfDue, revokeSession, type SessionLookup } from './services/sessions';
import { readSetupCompleted, SetupState } from './services/setup';

/** Per-request details supplied by the adapter. */
export interface Platform {
  clientIp: string | null;
  waitUntil(promise: Promise<unknown>): void;
}

/** Static file fetcher (Cloudflare: the ASSETS binding). */
export interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface HousekeyConfig {
  /** Instance locale, `en` by default. */
  locale?: string;
  /** Optional deployer-chosen setup code (used by first-run setup). */
  setupCode?: string;
}

export interface HousekeyOptions {
  db: HkDb;
  assets: AssetFetcher;
  config?: HousekeyConfig;
  clock?: () => number;
  random?: RandomBytes;
}

export interface HkEnv {
  Bindings: { platform: Platform };
  Variables: {
    auth: Promise<SessionLookup>;
    renewCookie: string;
  };
}

export type HousekeyApp = Hono<HkEnv>;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function isApiPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/');
}

function isSetupExempt(path: string): boolean {
  return path === '/setup' || path.startsWith('/api/setup/') || path.startsWith('/_hk/');
}

/** Replaces the context response without Hono merging the previous response's headers into it. */
function replaceResponse(c: Context<HkEnv>, res: Response): void {
  c.res = undefined;
  c.res = res;
}

/**
 * Creates the Housekey core: a Hono app. Adapters call `app.fetch(request, { platform })`.
 * Pending migrations run once per instance before the first request is handled; a failed run
 * answers 500 and is retried on the next request.
 */
export function createHousekey(options: HousekeyOptions): HousekeyApp {
  const svc: ServiceContext = {
    db: options.db,
    clock: options.clock ?? Date.now,
    random: options.random ?? defaultRandom,
  };
  const locale = resolveLocale(options.config?.locale);
  const t = translator(locale);
  const setup = new SetupState(svc);
  const runMigrations = createMigrationGate(() => migrate(options.db, coreMigrations, svc.clock));
  const app = new Hono<HkEnv>();

  function auth(c: Context<HkEnv>): Promise<SessionLookup> {
    let pending = c.get('auth');
    if (!pending) {
      pending = (async () => {
        const token = readSessionToken(c.req.raw);
        if (!token) return { status: 'none' } as const;
        const result = await lookupSession(svc, token);
        if (result.status !== 'active') {
          // The cookie is HttpOnly, so only the server can remove a dead one.
          c.set('renewCookie', clearSessionCookie());
        } else if (await renewSessionIfDue(svc, result.session)) {
          c.set('renewCookie', sessionCookie(token));
        }
        return result;
      })();
      c.set('auth', pending);
    }
    return pending;
  }

  app.onError((err, c) => {
    if (err instanceof HkHttpError) {
      return jsonError(err.status, err.code, err.message === err.code ? undefined : err.message, err.headers);
    }
    if (err instanceof MigrationError) console.error(`housekey: migration ${err.migrationId} failed`, err);
    else console.error('housekey: unhandled error', err);
    return isApiPath(c.req.path) ? errorResponse('internal') : errorPage(locale, t);
  });

  app.use('*', async (c, next) => {
    await next();
    const renew = c.get('renewCookie');
    if (!isApiPath(c.req.path) && !renew) return;
    let res = isApiPath(c.req.path) ? applyApiHeaders(c.res) : rewrap(c.res);
    if (renew) res.headers.append('Set-Cookie', renew);
    replaceResponse(c, res);
  });

  app.use('*', async (_c, next) => {
    await runMigrations();
    await next();
  });

  app.use('*', async (c, next) => {
    if (!isOriginAllowed(c.req.raw)) return errorResponse('bad_origin');
    await next();
  });

  app.use('*', async (c, next) => {
    if (isSetupExempt(c.req.path) || (await setup.isComplete())) return next();
    if (c.req.path === '/') {
      return new Response(null, { status: 302, headers: { Location: '/setup', 'Cache-Control': 'no-store' } });
    }
    return errorResponse('setup_required', undefined, { 'Cache-Control': 'no-store' });
  });

  app.get('/setup', async () => {
    if (await readSetupCompleted(svc)) return notFoundPage(locale, t);
    return setupPlaceholderPage(locale, t);
  });

  app.get('/', async (c) => {
    const result = await auth(c);
    if (result.status === 'active') return noAppPage(locale, t, result.person.name);
    return welcomePage(locale, t);
  });

  app.get('/join/:token', async (c) => {
    const token = c.req.param('token');
    const invite = TOKEN_PATTERN.test(token) ? await findValidInvite(svc, token) : null;
    if (!invite) return gonePage(locale, t);
    return joinPage(locale, t, {
      personName: invite.personName,
      inAppBrowser: isInAppBrowser(c.req.header('User-Agent') ?? null),
    });
  });

  app.post('/join/:token', async (c) => {
    const token = c.req.param('token');
    const claimed = TOKEN_PATTERN.test(token) ? await redeemInvite(svc, token, c.req.header('User-Agent') ?? null) : null;
    if (!claimed) return gonePage(locale, t);
    return new Response(null, {
      status: 303,
      headers: {
        Location: '/',
        'Set-Cookie': sessionCookie(claimed.token),
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
    });
  });

  app.get('/api/me', async (c) => {
    const result = await auth(c);
    if (result.status === 'none') return errorResponse('unauthenticated');
    if (result.status === 'revoked') return errorResponse('revoked');
    return c.json({
      person: { id: result.person.id, name: result.person.name },
      permissions: result.permissions,
      settings: result.person.settings,
      app: null,
      locale,
      viewAs: null,
    });
  });

  app.post('/api/me/signout', async (c) => {
    const result = await auth(c);
    if (result.status === 'none') return errorResponse('unauthenticated');
    if (result.status === 'revoked') return errorResponse('revoked');
    await revokeSession(svc, result.session.id);
    c.set('renewCookie', '');
    return new Response(null, {
      status: 204,
      headers: { 'Clear-Site-Data': '"cache"', 'Set-Cookie': clearSessionCookie() },
    });
  });

  app.all('/api/*', () => errorResponse('not_found'));
  app.all('/api', () => errorResponse('not_found'));

  app.all('*', (c) => options.assets.fetch(c.req.raw));

  return app;
}
