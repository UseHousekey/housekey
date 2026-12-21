import type { Context } from 'hono';
import { loggable, type CoreDeps, type HousekeyApp, type HkEnv } from './app.js';
import { newId, sha256Hex } from './crypto.js';
import { readJsonBody } from './http/body.js';
import { readSessionToken, sessionCookie } from './http/cookie.js';
import { errorResponse } from './http/errors.js';
import { notFoundPage, setupPage } from './pages.js';
import { normalizeName } from './services/people.js';
import {
  checkSetupCode,
  completeSetup,
  ensureGeneratedCode,
  formatGeneratedCode,
  readSetupCompleted,
  setupGlobalLimitReached,
  setupMode,
  type SetupCodeCheck,
  type SetupMode,
} from './services/setup.js';
import { canonicalTimeZone, storeTimeZone } from './timezone.js';
import { consumeChallenge, passkeyName, registrationOptions, relyingParty, storeChallenge, verifyRegistration } from './services/webauthn.js';

type Body = Record<string, unknown>;

async function readBody(c: Context<HkEnv>): Promise<Body> {
  const body = await readJsonBody(c.req.raw);
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Body) : {};
}

/**
 * The setup mode while setup is open, or null once it is complete. In generated mode it makes sure
 * the code exists and logs it, so the deployer can always find it in the server or Worker logs.
 */
export async function openSetup(deps: CoreDeps): Promise<SetupMode | null> {
  const { svc } = deps;
  if (await readSetupCompleted(svc)) return null;
  const mode = await setupMode(svc, deps.configuredSetupCode, await setupGlobalLimitReached(svc));
  if (mode.source === 'generated') {
    const code = await ensureGeneratedCode(svc);
    if (code) console.log(`housekey: setup code ${formatGeneratedCode(code)}`);
  }
  return mode;
}

/**
 * First-run setup (and recovery): `GET /setup` and `/api/setup/*`, open only while setup is not
 * complete. Every call carries the setup code and is rate limited.
 */
export function registerSetupRoutes(app: HousekeyApp, deps: CoreDeps): void {
  const { svc, key, locale, t } = deps;

  function codeFailure(check: Exclude<SetupCodeCheck, { status: 'ok' }>): Response {
    if (check.status === 'closed') return errorResponse('not_found');
    if (check.status === 'rate_limited') return errorResponse('rate_limited', undefined, { 'Retry-After': String(check.retryAfter) });
    return errorResponse('forbidden', 'Wrong setup code');
  }

  function check(c: Context<HkEnv>, body: Body) {
    return checkSetupCode(svc, key, { code: body.code, configured: deps.configuredSetupCode, clientIp: c.env.platform.clientIp });
  }

  app.get('/setup', async () => {
    // Logs a generated code on every visit while setup is open.
    const mode = await openSetup(deps);
    if (!mode) return notFoundPage(locale, t);
    return setupPage(locale, t, mode, deps.setupCodeTooShort, deps.setupCodeSource);
  });

  app.post('/api/setup/check', async (c) => {
    const result = await check(c, await readBody(c));
    if (result.status !== 'ok') return codeFailure(result);
    return c.json({ recovery: result.mode.recovery, adminName: result.adminName });
  });

  app.post('/api/setup/options', async (c) => {
    const body = await readBody(c);
    const result = await check(c, body);
    if (result.status !== 'ok') return codeFailure(result);
    const name = result.adminName ?? normalizeName(body.name);
    // A new admin's person id is the challenge id, so the passkey's user handle matches the person.
    const challengeId = newId(svc.random);
    const options = await registrationOptions(svc, relyingParty(c.req.raw), { id: result.adminId ?? challengeId, name }, []);
    await storeChallenge(svc, { id: challengeId, sessionId: null, purpose: 'setup-register', challenge: options.challenge });
    return c.json({ challengeId, options });
  });

  app.post('/api/setup/complete', async (c) => {
    const body = await readBody(c);
    const result = await check(c, body);
    if (result.status !== 'ok') return codeFailure(result);
    const name = result.adminName ?? normalizeName(body.name);
    const challenge = await consumeChallenge(svc, { id: body.challengeId, sessionId: null, purpose: 'setup-register' });
    if (!challenge) return errorResponse('invalid_body', 'The passkey request expired; try again');
    const passkey = await verifyRegistration(relyingParty(c.req.raw), body.response, challenge);
    if (!passkey) return errorResponse('invalid_body', 'The passkey could not be verified');
    const token = readSessionToken(c.req.raw);
    const done = await completeSetup(svc, {
      newPersonId: body.challengeId as string,
      adminId: result.adminId,
      name,
      recovery: result.mode.recovery,
      passkey,
      passkeyName: passkeyName(body.passkeyName, 'Passkey'),
      userAgent: c.req.header('User-Agent') ?? null,
      replacesTokenHash: token ? await sha256Hex(token) : null,
    });
    if (!done) return errorResponse('not_found', 'Setup is already complete');
    deps.setup.markComplete();
    // The admin's browser knows the household's time zone; daily jobs run by it unless TIMEZONE says otherwise.
    const zone = canonicalTimeZone(body.timeZone);
    if (zone) {
      // Best effort: setup is already complete, so a failed write must not cost the admin their session cookie.
      await storeTimeZone(svc.db, zone).catch((err: unknown) =>
        console.error('housekey: storing the time zone from setup failed; daily jobs run by UTC unless TIMEZONE is set', loggable(err)),
      );
    }
    else if (body.timeZone !== undefined) console.warn('housekey: setup reported a time zone this runtime does not know; daily jobs run by UTC unless TIMEZONE is set');
    c.set('renewCookie', '');
    return c.json({ stepupToken: done.stepupToken, stepupUntil: done.stepupUntil }, 200, { 'Set-Cookie': sessionCookie(done.sessionToken) });
  });

  app.all('/api/setup/*', () => errorResponse('not_found'));
}
