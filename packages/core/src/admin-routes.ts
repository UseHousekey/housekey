import type { Context } from 'hono';
import { and, gt, isNull } from 'drizzle-orm';
import { CLEAR_SITE_DATA, type ActiveAuth, type CoreDeps, type HkEnv, type HousekeyApp } from './app.js';
import { sha256Hex } from './crypto.js';
import { readSessionToken, sessionCookie } from './http/cookie.js';
import { readJsonBody } from './http/body.js';
import { errorResponse, HkHttpError } from './http/errors.js';
import { PAGE_CSP } from './http/headers.js';
import { adminSignInPage, notFoundPage } from './pages.js';
import { ADMIN_PERMISSION } from './services/admins.js';
import { listAudit } from './services/audit.js';
import { ValidationError } from './services/errors.js';
import { runHousekeeping } from './services/housekeeping.js';
import { createInvite, listInvites, revokeInvite } from './services/invites.js';
import { beginPasskeyRegistration, finishPasskeyRegistration, removePasskey, renamePasskey } from './services/passkeys.js';
import { createPerson, deletePerson, disablePerson, enablePerson, getPerson, listPeople, updatePersonFields } from './services/people.js';
import { listOverrides, removePermissionOverride, setPermissionOverride } from './services/permissions.js';
import { createRole, listRoles, rolesOf, setPersonRoles, updateRole } from './services/roles.js';
import { beginPasskeySignIn, finishPasskeySignIn } from './services/signin.js';
import { listActiveSessions, listSessions, revokeAllSessions, revokeSession, setSessionLabel } from './services/sessions.js';
import { ADMIN_PAGE_HEADER, adminPageNonce, beginStepUp, checkStepUp, finishStepUp, fromAdminPage, hasFreshAssertion, STEPUP_HEADER } from './services/stepup.js';
import { exitViewAs, startViewAs } from './services/viewas.js';
import { listPasskeys, relyingParty } from './services/webauthn.js';
import { hkInvite, hkPasskey, hkPerson, hkPersonPermission, hkPersonRole, hkRole, hkSession } from './schema.js';
import { instanceTimeZone } from './timezone.js';

type Body = Record<string, unknown>;

async function readBody(c: Context<HkEnv>): Promise<Body> {
  const body = await readJsonBody(c.req.raw);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('Body must be a JSON object');
  return body as Body;
}

function optionalString(body: Body, key: string): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ValidationError(`${key} must be a string`);
  return value;
}



const ADMIN_FILE = /\/[^/]*\.[^/]+$/;
// Browsers fetch manifests (and install icons) without cookies; these files reveal nothing.
const ADMIN_UNGATED = new Set(['/admin/manifest.webmanifest', '/admin/icon-192.png', '/admin/icon-512.png', '/admin/icon-maskable-512.png']);
const ADMIN_PAGE_PLACEHOLDER = '<meta name="hk-admin-page" content="">';

/**
 * Whether a request loads a document in a top-level browsing context. Requests without Fetch
 * Metadata (older browsers) count as navigations.
 */
function isTopLevelNavigation(request: Request): boolean {
  const mode = request.headers.get('Sec-Fetch-Mode');
  if (mode === null) return true;
  return mode === 'navigate' && request.headers.get('Sec-Fetch-Dest') === 'document';
}

function adminHeaders(res: Response): Response {
  const out = new Response(res.body, res);
  out.headers.set('Content-Security-Policy', PAGE_CSP);
  out.headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  out.headers.set('Cache-Control', 'private, no-store');
  out.headers.set('Vary', 'Cookie');
  out.headers.set('X-Content-Type-Options', 'nosniff');
  out.headers.set('Referrer-Policy', 'same-origin');
  out.headers.set('X-Frame-Options', 'DENY');
  return out;
}

/** Audit actions whose target is a person id; a new one must be added here, or a deleted target reads as an item that no longer exists. */
const PERSON_TARGETS = new Set([
  'person.create',
  'person.rename',
  'person.app',
  'person.disable',
  'person.enable',
  'person.delete',
  'settings.update',
  'permission.override',
  'permission.override_remove',
  'role.assign',
  'role.unassign',
  'session.revoke_all',
  'view_as.start',
  'view_as.exit',
  'setup.completed',
  'setup.recovered',
]);

/** Shape of a person in admin API lists. */
export interface AdminPersonSummary {
  id: string;
  name: string;
  appId: string | null;
  /** The app the person actually gets: `appId` while it is in this build, else the default app. */
  effectiveAppId: string | null;
  createdAt: number;
  disabledAt: number | null;
  roleIds: string[];
  activeSessions: number;
  /** The newest `lastSeenAt` of the person's active sessions; null without any. */
  lastSeenAt: number | null;
  /** Invite links that are neither used, cancelled nor expired. */
  liveInvites: number;
}

/**
 * The admin section: gated admin assets under `/admin`, the step-up ceremony and the admin API under
 * `/api/admin/*`. Every admin API call needs the session cookie, the `admin` permission and a live
 * step-up token in `X-HK-Stepup`; the ceremony endpoints need only the first two. Without an admin
 * session `/admin/` offers passkey sign-in (`/api/hk/signin/*`), which creates a new admin session.
 */
export function registerAdminRoutes(app: HousekeyApp, deps: CoreDeps): void {
  const { svc, registry, locale, t } = deps;

  async function adminOf(c: Context<HkEnv>): Promise<ActiveAuth | null> {
    const result = await deps.auth(c);
    return result.status === 'active' && result.permissions.includes(ADMIN_PERMISSION) ? result : null;
  }

  app.on(['GET', 'HEAD'], ['/admin', '/admin/*'], async (c) => {
    const url = new URL(c.req.url);
    if (ADMIN_UNGATED.has(url.pathname)) return deps.assets.fetch(c.req.raw);
    if (url.pathname === '/admin') return new Response(null, { status: 302, headers: { Location: '/admin/', 'Cache-Control': 'no-store' } });
    const admin = await adminOf(c);
    if (!admin) {
      // Every instance has an admin and this path is well known, so offering the sign-in reveals nothing.
      // The admin section's own files stay hidden.
      if (ADMIN_FILE.test(url.pathname)) return notFoundPage(locale, t);
      const result = await deps.auth(c);
      return adminSignInPage(locale, t, { signedInAs: result.status === 'active' ? result.person.name : null });
    }
    if (ADMIN_FILE.test(url.pathname)) {
      const asset = await deps.assets.fetch(c.req.raw);
      return asset.status === 404 ? notFoundPage(locale, t) : adminHeaders(asset);
    }
    // The page carries the nonce the passkey ceremony needs. Serving it only to top-level navigations
    // (which COOP and frame-ancestors keep away from other windows) keeps it out of reach of app scripts.
    if (!isTopLevelNavigation(c.req.raw)) return notFoundPage(locale, t);
    const asset = await deps.assets.fetch(new Request(new URL('/admin/index.html', url.origin), { headers: c.req.raw.headers }));
    if (asset.status === 404) return notFoundPage(locale, t);
    const page = (await asset.text()).replace(ADMIN_PAGE_PLACEHOLDER, `<meta name="hk-admin-page" content="${await adminPageNonce(deps.key, admin.session.id)}">`);
    const headers = new Headers(asset.headers);
    headers.set('Content-Type', 'text/html; charset=utf-8');
    headers.delete('Content-Length');
    headers.delete('ETag');
    return adminHeaders(new Response(c.req.method === 'HEAD' ? null : page, { status: 200, headers }));
  });
  app.all('/admin', () => notFoundPage(locale, t));
  app.all('/admin/*', () => notFoundPage(locale, t));

  app.post('/api/hk/signin/options', async (c) => {
    await readJsonBody(c.req.raw);
    return c.json(await beginPasskeySignIn(svc, deps.key, relyingParty(c.req.raw)));
  });

  app.post('/api/hk/signin/verify', async (c) => {
    const body = await readJsonBody(c.req.raw);
    const fields = body && typeof body === 'object' && !Array.isArray(body) ? (body as Body) : {};
    const presented = readSessionToken(c.req.raw);
    const result = await finishPasskeySignIn(svc, deps.key, relyingParty(c.req.raw), {
      challengeId: fields.challengeId,
      response: fields.response,
      userAgent: c.req.header('User-Agent') ?? null,
      replacesTokenHash: presented ? await sha256Hex(presented) : null,
    });
    if (result.status === 'expired') return errorResponse('invalid_body', 'The sign-in request expired; try again', undefined, 'expired');
    if (result.status === 'refused') return errorResponse('forbidden', "That passkey can't sign in here", undefined, 'passkey_refused');
    // The new cookie replaces whatever the request carried; never append a clearing cookie after it.
    c.set('renewCookie', '');
    const live = c.env.platform.live;
    if (result.replacedSessionId !== null && live) {
      c.env.platform.waitUntil(live.reset().catch((err: unknown) => console.error('housekey: closing live sockets failed', err)));
    }
    const headers: Record<string, string> = { 'Set-Cookie': sessionCookie(result.token) };
    // The device was signed in before, maybe as someone else: drop what apps stored for that session.
    if (presented) headers['Clear-Site-Data'] = CLEAR_SITE_DATA;
    return c.json({}, 200, headers);
  });
  app.all('/api/hk/signin/*', () => errorResponse('not_found'));

  app.use('/api/admin/*', async (c, next) => {
    const result = await deps.auth(c);
    if (result.status === 'none') return errorResponse('unauthenticated');
    if (result.status === 'revoked') return errorResponse('revoked');
    if (!result.permissions.includes(ADMIN_PERMISSION)) return errorResponse('forbidden');
    // Checked before the step-up, whose sliding extension writes: a request that doesn't come from
    // the admin page itself (an app tab, a page restored from the back/forward cache) changes nothing.
    if (!(await fromAdminPage(c.req.header(ADMIN_PAGE_HEADER), deps.key, result.session.id))) {
      return errorResponse('stepup_required', 'Open the admin section to confirm', undefined, 'admin_page');
    }
    if (c.req.path.startsWith('/api/admin/stepup/')) {
      if (result.readOnly) return errorResponse('view_as_read_only', 'Exit view-as first');
    } else if (!(await checkStepUp(svc, result.session, c.req.header(STEPUP_HEADER)))) {
      return errorResponse('stepup_required');
    }
    c.set('admin', result);
    await next();
  });

  app.post('/api/admin/stepup/options', async (c) => {
    const admin = c.get('admin');
    const started = await beginStepUp(svc, relyingParty(c.req.raw), admin.session);
    if (!started) return errorResponse('forbidden', 'No passkey registered', undefined, 'no_passkey');
    return c.json(started);
  });

  app.post('/api/admin/stepup/verify', async (c) => {
    const admin = c.get('admin');
    const body = await readBody(c);
    const result = await finishStepUp(svc, relyingParty(c.req.raw), admin.session, { challengeId: body.challengeId, response: body.response });
    if (!result.ok) return errorResponse('stepup_required', 'Passkey confirmation failed', undefined, 'passkey_failed');
    c.env.platform.waitUntil(
      runHousekeeping(svc).catch((err: unknown) => console.error('housekey: housekeeping failed', err instanceof Error ? err.message : err)),
    );
    return c.json({ token: result.token, until: result.until });
  });

  app.get('/api/admin/state', async (c) => {
    const admin = c.get('admin');
    const [roles, overrides] = await Promise.all([listRoles(svc), svc.db.orm.select({ permission: hkPersonPermission.permission }).from(hkPersonPermission)]);
    const apps = registry.ids().map((id) => {
      const entry = registry.get(id)!;
      return { id, name: entry.name, description: entry.description ?? null, permissions: entry.permissions };
    });
    const known = new Set<string>([ADMIN_PERMISSION]);
    for (const m of deps.modules) for (const p of m.permissions) known.add(p.id);
    for (const a of apps) for (const p of a.permissions) known.add(p);
    for (const r of roles) for (const p of r.permissions) known.add(p);
    for (const o of overrides) known.add(o.permission);
    const viewing = admin.viewAs ? { personId: admin.viewAs.person.id, name: admin.viewAs.person.name } : null;
    const variable = deps.timeZoneVariable();
    const timeZone = await instanceTimeZone(svc.db, variable.configured);
    return c.json({
      admin: { id: admin.person.id, name: admin.person.name },
      sessionId: admin.session.id,
      stepupUntil: admin.session.stepupUntil,
      viewAs: viewing,
      apps,
      defaultAppId: registry.defaultId(),
      modules: deps.modules,
      timeZone: variable.rejected === null ? timeZone : { zone: timeZone.zone, source: 'invalid', rejected: variable.rejected },
      permissions: [...known].sort(),
      locale,
    });
  });

  app.get('/api/admin/people', async (c) => {
    const now = svc.clock();
    const [people, links, sessions, invites] = await Promise.all([
      listPeople(svc),
      svc.db.orm.select().from(hkPersonRole),
      svc.db.orm
        .select({ personId: hkSession.personId, lastSeenAt: hkSession.lastSeenAt })
        .from(hkSession)
        .where(and(isNull(hkSession.revokedAt), gt(hkSession.expiresAt, now))),
      svc.db.orm
        .select({ personId: hkInvite.personId })
        .from(hkInvite)
        .where(and(isNull(hkInvite.usedAt), isNull(hkInvite.revokedAt), gt(hkInvite.expiresAt, now))),
    ]);
    const out: AdminPersonSummary[] = people.map((p) => ({
      id: p.id,
      name: p.name,
      appId: p.appId,
      effectiveAppId: registry.resolve(p.appId)?.id ?? null,
      createdAt: p.createdAt,
      disabledAt: p.disabledAt,
      roleIds: links.filter((l) => l.personId === p.id).map((l) => l.roleId),
      activeSessions: sessions.filter((s) => s.personId === p.id).length,
      lastSeenAt: Math.max(...sessions.filter((s) => s.personId === p.id).map((s) => s.lastSeenAt), 0) || null,
      liveInvites: invites.filter((i) => i.personId === p.id).length,
    }));
    return c.json({ people: out });
  });

  function validAppId(value: unknown): string | null {
    if (value === null) return null;
    if (typeof value !== 'string' || !registry.get(value)) throw new ValidationError('Unknown app', 'unknown_app');
    return value;
  }

  app.post('/api/admin/people', async (c) => {
    const admin = c.get('admin');
    const body = await readBody(c);
    const person = await createPerson(svc, { name: optionalString(body, 'name') ?? '', appId: validAppId(body.appId ?? null) }, admin.person.id);
    return c.json({ person }, 201);
  });

  async function requirePerson(id: string) {
    const person = await getPerson(svc, id);
    if (!person) throw HkHttpError.of('not_found');
    return person;
  }

  app.get('/api/admin/people/:id', async (c) => {
    const person = await requirePerson(c.req.param('id'));
    const [roleIds, overrides, sessions, invites] = await Promise.all([
      rolesOf(svc, person.id),
      listOverrides(svc, person.id),
      listSessions(svc, person.id),
      listInvites(svc, person.id),
    ]);
    const roles = await listRoles(svc);
    const permissions = new Set<string>();
    for (const r of roles) if (roleIds.includes(r.id)) for (const p of r.permissions) permissions.add(p);
    for (const o of overrides) if (o.effect === 'allow') permissions.add(o.permission);
    for (const o of overrides) if (o.effect === 'deny') permissions.delete(o.permission);
    const now = svc.clock();
    return c.json({
      person,
      effectiveAppId: registry.resolve(person.appId)?.id ?? null,
      roleIds,
      overrides,
      permissions: person.disabledAt === null ? [...permissions].sort() : [],
      sessions: sessions.map((s) => ({ ...s, active: s.revokedAt === null && s.expiresAt > now })),
      invites,
    });
  });

  app.patch('/api/admin/people/:id', async (c) => {
    const admin = c.get('admin');
    const person = await requirePerson(c.req.param('id'));
    const body = await readBody(c);
    await updatePersonFields(
      svc,
      person.id,
      {
        name: optionalString(body, 'name'),
        appId: 'appId' in body ? validAppId(body.appId) : undefined,
        settings: 'settings' in body ? body.settings : undefined,
      },
      admin.person.id,
    );
    return c.json({ person: await getPerson(svc, person.id) });
  });

  app.post('/api/admin/people/:id/disable', async (c) => {
    const admin = c.get('admin');
    const person = await requirePerson(c.req.param('id'));
    await disablePerson(svc, person.id, admin.person.id);
    return c.json({ person: await getPerson(svc, person.id) });
  });

  app.post('/api/admin/people/:id/enable', async (c) => {
    const admin = c.get('admin');
    const person = await requirePerson(c.req.param('id'));
    await enablePerson(svc, person.id, admin.person.id);
    return c.json({ person: await getPerson(svc, person.id) });
  });

  app.delete('/api/admin/people/:id', async (c) => {
    const admin = c.get('admin');
    const person = await requirePerson(c.req.param('id'));
    if (person.disabledAt === null) throw new ValidationError('Disable this person first', 'person_not_disabled');
    // Deleting can't be undone, so like adding a passkey it needs a passkey confirmation from the last few minutes.
    if (!hasFreshAssertion(admin.session, svc.clock())) return errorResponse('stepup_required', 'Confirm with your passkey again', undefined, 'fresh');
    if (!(await deletePerson(svc, person.id, admin.person.id))) throw new ValidationError('Disable this person first', 'person_not_disabled');
    return c.json({ ok: true });
  });

  app.put('/api/admin/people/:id/roles', async (c) => {
    const admin = c.get('admin');
    const person = await requirePerson(c.req.param('id'));
    const body = await readBody(c);
    if (!Array.isArray(body.roleIds)) throw new ValidationError('roleIds must be a list');
    await setPersonRoles(svc, person.id, body.roleIds as string[], admin.person.id);
    return c.json({ roleIds: await rolesOf(svc, person.id) });
  });

  app.put('/api/admin/people/:id/overrides', async (c) => {
    const admin = c.get('admin');
    const person = await requirePerson(c.req.param('id'));
    const body = await readBody(c);
    const permission = optionalString(body, 'permission') ?? '';
    if (body.effect === null) await removePermissionOverride(svc, person.id, permission, admin.person.id);
    else if (body.effect === 'allow' || body.effect === 'deny') await setPermissionOverride(svc, person.id, permission, body.effect, admin.person.id);
    else throw new ValidationError('effect must be "allow", "deny" or null');
    return c.json({ overrides: await listOverrides(svc, person.id) });
  });

  app.post('/api/admin/people/:id/invites', async (c) => {
    const admin = c.get('admin');
    const person = await requirePerson(c.req.param('id'));
    if (person.disabledAt !== null) throw new ValidationError('This person is disabled', 'person_disabled');
    const body = await readBody(c);
    if (body.days !== undefined && typeof body.days !== 'number') throw new ValidationError('days must be a number');
    const invite = await createInvite(svc, person.id, { days: body.days as number | undefined, actorPersonId: admin.person.id });
    // The plaintext link exists only in this response.
    const url = `${new URL(c.req.url).origin}/join/${invite.token}`;
    return c.json({ id: invite.id, url, expiresAt: invite.expiresAt }, 201);
  });

  app.post('/api/admin/invites/:id/revoke', async (c) => {
    const admin = c.get('admin');
    if (!(await revokeInvite(svc, c.req.param('id'), admin.person.id))) return errorResponse('not_found');
    return c.json({ ok: true });
  });

  app.post('/api/admin/people/:id/sessions/revoke', async (c) => {
    const admin = c.get('admin');
    const person = await requirePerson(c.req.param('id'));
    // The device making the call stays signed in: without it the admin could only get back in through recovery.
    return c.json({ revoked: await revokeAllSessions(svc, person.id, admin.person.id, admin.session.id) });
  });

  app.get('/api/admin/sessions', async (c) => {
    return c.json({ sessions: await listActiveSessions(svc) });
  });

  app.patch('/api/admin/sessions/:id', async (c) => {
    const admin = c.get('admin');
    const body = await readBody(c);
    if (body.label !== null && typeof body.label !== 'string') throw new ValidationError('label must be a string or null');
    if (!(await setSessionLabel(svc, c.req.param('id'), body.label as string | null, admin.person.id))) return errorResponse('not_found');
    return c.json({ ok: true });
  });

  app.post('/api/admin/sessions/:id/revoke', async (c) => {
    const admin = c.get('admin');
    if (c.req.param('id') === admin.session.id) throw new ValidationError('Use sign out on this device', 'own_session');
    if (!(await revokeSession(svc, c.req.param('id'), { actorPersonId: admin.person.id, audit: true }))) return errorResponse('not_found');
    return c.json({ ok: true });
  });

  app.get('/api/admin/roles', async (c) => c.json({ roles: await listRoles(svc) }));

  app.post('/api/admin/roles', async (c) => {
    const admin = c.get('admin');
    const body = await readBody(c);
    const role = await createRole(svc, { name: optionalString(body, 'name') ?? '', permissions: (body.permissions ?? []) as string[] }, admin.person.id);
    return c.json({ role }, 201);
  });

  app.patch('/api/admin/roles/:id', async (c) => {
    const admin = c.get('admin');
    const body = await readBody(c);
    const input: { name?: string; permissions?: string[] } = {};
    const name = optionalString(body, 'name');
    if (name !== undefined) input.name = name;
    if (body.permissions !== undefined) input.permissions = body.permissions as string[];
    if (!(await updateRole(svc, c.req.param('id'), input, admin.person.id))) return errorResponse('not_found');
    return c.json({ roles: await listRoles(svc) });
  });

  app.get('/api/admin/passkeys', async (c) => {
    const admin = c.get('admin');
    const passkeys = await listPasskeys(svc, admin.person.id);
    return c.json({ passkeys: passkeys.map(({ publicKey: _publicKey, counter: _counter, ...p }) => p) });
  });

  app.post('/api/admin/passkeys/options', async (c) => {
    const admin = c.get('admin');
    if (!hasFreshAssertion(admin.session, svc.clock())) return errorResponse('stepup_required', 'Confirm with your passkey again', undefined, 'fresh');
    return c.json(await beginPasskeyRegistration(svc, relyingParty(c.req.raw), admin.session, admin.person.name));
  });

  app.post('/api/admin/passkeys', async (c) => {
    const admin = c.get('admin');
    const body = await readBody(c);
    const added = await finishPasskeyRegistration(svc, relyingParty(c.req.raw), admin.session, {
      challengeId: body.challengeId,
      response: body.response,
      name: body.name,
    });
    if (!added) return errorResponse('invalid_body', 'The passkey could not be verified', undefined, 'passkey_failed');
    return c.json({ passkey: { id: added.id, name: added.name, createdAt: added.createdAt } }, 201);
  });

  app.patch('/api/admin/passkeys/:id', async (c) => {
    const admin = c.get('admin');
    const body = await readBody(c);
    if (!(await renamePasskey(svc, admin.person.id, c.req.param('id'), body.name))) return errorResponse('not_found');
    return c.json({ ok: true });
  });

  app.delete('/api/admin/passkeys/:id', async (c) => {
    const admin = c.get('admin');
    const result = await removePasskey(svc, admin.person.id, c.req.param('id'));
    if (result === 'not_found') return errorResponse('not_found');
    if (result === 'last') throw new ValidationError('The last passkey cannot be removed', 'last_passkey');
    return c.json({ ok: true });
  });

  app.get('/api/admin/audit', async (c) => {
    const rows = await listAudit(svc, 200);
    const { orm } = svc.db;
    // A target is a person, role, session, invite or passkey id; resolve each to something readable.
    // These tables stay small (housekeeping prunes ended sessions and invites), so they are read whole
    // rather than filtered by a long id list, which would also hit D1's bound-parameter limit.
    const [people, roles, sessions, invites, passkeys] = await svc.db.batch([
      orm.select({ id: hkPerson.id, name: hkPerson.name }).from(hkPerson),
      orm.select({ id: hkRole.id, name: hkRole.name }).from(hkRole),
      orm
        .select({ id: hkSession.id, personId: hkSession.personId, label: hkSession.label, userAgent: hkSession.userAgent })
        .from(hkSession),
      orm.select({ id: hkInvite.id, personId: hkInvite.personId }).from(hkInvite),
      orm.select({ id: hkPasskey.id, name: hkPasskey.name }).from(hkPasskey),
    ]);
    const names = new Map(people.map((p) => [p.id, p.name]));
    const targetNames = new Map<string, string>([...names]);
    for (const r of roles) targetNames.set(r.id, r.name);
    for (const p of passkeys) targetNames.set(p.id, p.name);
    for (const i of invites) if (names.has(i.personId)) targetNames.set(i.id, names.get(i.personId)!);
    const devices = new Map(sessions.map((s) => [s.id, { personName: names.get(s.personId) ?? null, label: s.label, userAgent: s.userAgent }]));
    // People are the only actors and are never removed other than by deleting them, so an unknown
    // person id is a deleted person; the entry says so instead of naming them.
    const deleted = (personId: unknown) => typeof personId === 'string' && !names.has(personId);
    return c.json({
      entries: rows.map((r) => {
        const detail = JSON.parse(r.detail) as Record<string, unknown>;
        return {
          ...r,
          detail,
          actorName: r.actorPersonId ? (names.get(r.actorPersonId) ?? null) : null,
          actorDeleted: deleted(r.actorPersonId),
          targetName: r.target ? (targetNames.get(r.target) ?? devices.get(r.target)?.personName ?? null) : null,
          targetDevice: r.target ? (devices.get(r.target) ?? null) : null,
          targetDeleted: PERSON_TARGETS.has(r.action) ? deleted(r.target) : (r.action === 'invite.create' || r.action === 'invite.revoke') && deleted(detail.personId),
        };
      }),
    });
  });

  app.post('/api/admin/view-as', async (c) => {
    const admin = c.get('admin');
    const body = await readBody(c);
    if (!(await startViewAs(svc, admin.session, body.personId))) throw new ValidationError('Unknown or disabled person', 'unknown_person');
    return c.json({ ok: true });
  });

  app.delete('/api/admin/view-as', async (c) => {
    const admin = c.get('admin');
    await exitViewAs(svc, admin.session);
    return c.json({ ok: true });
  });
}
