import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { hkChallenge, webauthn } from '@housekey/core/internal';
import { joinAs, makeCore, ORIGIN } from '../../../test/support/helpers';

describe('WebAuthn services', () => {
  it('derives the relying party from the request URL', () => {
    expect(webauthn.relyingParty(new Request('https://home.example.org/api/admin/stepup/options'))).toEqual({
      id: 'home.example.org',
      origin: 'https://home.example.org',
    });
  });

  it('consumes a challenge once, only for its session and purpose and before it expires', async () => {
    const core = await makeCore();
    const store = (id: string) => webauthn.storeChallenge(core.svc, { id, sessionId: 's1', purpose: 'stepup', challenge: `c-${id}` });
    await store('a');
    expect(await webauthn.consumeChallenge(core.svc, { id: 'a', sessionId: 's2', purpose: 'stepup' })).toBeNull();
    expect(await webauthn.consumeChallenge(core.svc, { id: 'a', sessionId: 's1', purpose: 'register' })).toBeNull();
    expect(await webauthn.consumeChallenge(core.svc, { id: 'a', sessionId: 's1', purpose: 'stepup' })).toBe('c-a');
    expect(await webauthn.consumeChallenge(core.svc, { id: 'a', sessionId: 's1', purpose: 'stepup' })).toBeNull();
    await store('b');
    core.clock.advance(5 * 60_000);
    expect(await webauthn.consumeChallenge(core.svc, { id: 'b', sessionId: 's1', purpose: 'stepup' })).toBeNull();
    expect(await webauthn.consumeChallenge(core.svc, { id: 42, sessionId: 's1', purpose: 'stepup' })).toBeNull();
    expect(await core.svc.db.orm.select().from(hkChallenge).where(eq(hkChallenge.id, 'b'))).toHaveLength(1);
  });

  it('rejects malformed responses without throwing', async () => {
    const rp = { id: 'hk.test', origin: ORIGIN };
    expect(await webauthn.verifyRegistration(rp, { nope: true }, 'abc')).toBeNull();
    expect(await webauthn.verifyRegistration(rp, null, 'abc')).toBeNull();
    expect(webauthn.assertionCredentialId('x')).toBeNull();
  });
});
