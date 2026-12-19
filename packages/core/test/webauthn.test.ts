import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { hkChallenge, webauthn } from '@housekey/core/internal';
import { registerPasskey } from '../../../test/support/admin';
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

  // Workers bill CPU time, and the free plan allows 10 ms per request. Date.now() only advances
  // across I/O in workerd, so a batch of verifications is bracketed by small database reads and the time of an
  // empty bracket is subtracted.
  it('verifies an ES256 assertion well within the CPU budget', async () => {
    const core = await makeCore();
    const { personId } = await joinAs(core, 'Alice');
    const passkey = await registerPasskey(core, personId);
    const rp = { id: passkey.rpId, origin: ORIGIN };
    const stored = (await webauthn.listPasskeys(core.svc, personId))[0]!;
    const runs = 50;
    const inputs: { challenge: string; response: unknown }[] = [];
    for (let i = 0; i < runs; i++) {
      const options = await webauthn.authenticationOptions(core.svc, rp, [stored]);
      inputs.push({ challenge: options.challenge, response: await passkey.assert(options) });
    }
    const tick = () => core.svc.db.orm.select().from(hkChallenge).limit(1);
    const bracket = async (work: () => Promise<void>) => {
      await tick();
      const start = Date.now();
      await work();
      await tick();
      return Date.now() - start;
    };
    const empty = await bracket(async () => {});
    const total = await bracket(async () => {
      for (const input of inputs) expect(await webauthn.verifyAssertion(rp, input.response, input.challenge, stored)).not.toBeNull();
    });
    const perVerification = Math.max(0, total - empty) / runs;
    const summary = `${perVerification.toFixed(2)} ms per verification (${runs} runs, ${total} ms total, ${empty} ms overhead)`;
    expect(perVerification, summary).toBeLessThan(10);
  });
});
