import { eq } from '@housekey/core/drizzle';
import { ADMIN_PAGE_HEADER, hkPasskey, hkSession, instanceKey, people, roles, sha256Hex, stepup, webauthn } from '@housekey/core/internal';
import { cookieHeader, joinAs, ORIGIN, type TestCore } from './helpers.js';
import { softPasskey, type SoftPasskey } from './webauthn.js';

export interface TestAdmin {
  personId: string;
  /** Session cookie token. */
  token: string;
  passkey: SoftPasskey;
  /** Step-up token for `X-HK-Stepup`. */
  stepup: string;
  /** Admin page nonce of the session, for `X-HK-Admin-Page`. */
  nonce: string;
}

/** Registers a software passkey for a person directly in the database. */
export async function registerPasskey(core: TestCore, personId: string, name = 'Test key'): Promise<SoftPasskey> {
  const passkey = await softPasskey(ORIGIN);
  const rp = { id: passkey.rpId, origin: ORIGIN };
  const options = await webauthn.registrationOptions(core.svc, rp, { id: personId, name: 'x' }, []);
  const verified = await webauthn.verifyRegistration(rp, await passkey.register(options), options.challenge);
  if (!verified) throw new Error('test passkey registration failed');
  await core.svc.db.orm.insert(hkPasskey).values({
    id: verified.id,
    personId,
    publicKey: verified.publicKey,
    counter: verified.counter,
    transports: JSON.stringify(verified.transports),
    name,
    createdAt: core.clock.now,
  });
  return passkey;
}

export function postJson(core: TestCore, path: string, body: unknown, headers: Record<string, string> = {}, method = 'POST') {
  return core.request(path, {
    method,
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

/** The admin page nonce for the session behind a cookie token, as the admin page would carry it. */
export async function adminPageNonceFor(core: TestCore, token: string): Promise<string> {
  const session = await core.svc.db.orm.select({ id: hkSession.id }).from(hkSession).where(eq(hkSession.tokenHash, await sha256Hex(token))).get();
  if (!session) throw new Error('no session for token');
  return stepup.adminPageNonce(instanceKey(core.svc), session.id);
}

/** Cookie plus admin page nonce: what the admin page sends to the passkey ceremony. */
export async function ceremonyHeaders(core: TestCore, token: string): Promise<Record<string, string>> {
  return { ...cookieHeader(token), [ADMIN_PAGE_HEADER]: await adminPageNonceFor(core, token) };
}

/** Runs the step-up ceremony through the API and returns the response of the verify call. */
export async function stepUpResponse(core: TestCore, token: string, passkey: SoftPasskey): Promise<Response> {
  const headers = await ceremonyHeaders(core, token);
  const started = await postJson(core, '/api/admin/stepup/options', {}, headers);
  if (started.status !== 200) return started;
  const { challengeId, options } = (await started.json()) as { challengeId: string; options: { challenge: string } };
  return postJson(core, '/api/admin/stepup/verify', { challengeId, response: await passkey.assert(options) }, headers);
}

export async function stepUp(core: TestCore, token: string, passkey: SoftPasskey): Promise<string> {
  const res = await stepUpResponse(core, token, passkey);
  if (res.status !== 200) throw new Error(`step-up failed with ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { token: string }).token;
}

/** An admin (role `admin`), signed in through an invite, with a passkey and a live step-up. */
export async function makeAdmin(core: TestCore, name = 'Admin'): Promise<TestAdmin> {
  const { personId, token } = await joinAs(core, name);
  const role = (await roles.getRoleByName(core.svc, 'admin')) ?? (await roles.createRole(core.svc, { name: 'admin', permissions: ['admin'] }));
  await roles.assignRole(core.svc, personId, role.id);
  const passkey = await registerPasskey(core, personId);
  return { personId, token, passkey, stepup: await stepUp(core, token, passkey), nonce: await adminPageNonceFor(core, token) };
}

/** What the admin page sends on every admin call: cookie, step-up token and page nonce. */
export function adminHeaders(admin: TestAdmin): Record<string, string> {
  return { ...cookieHeader(admin.token), 'X-HK-Stepup': admin.stepup, [ADMIN_PAGE_HEADER]: admin.nonce };
}

/** Calls the admin API as the admin page does. */
export function adminApi(core: TestCore, admin: TestAdmin, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { ...adminHeaders(admin), Origin: ORIGIN };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return core.request(`/api/admin${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

export async function createPerson(core: TestCore, name: string) {
  return people.createPerson(core.svc, { name });
}
