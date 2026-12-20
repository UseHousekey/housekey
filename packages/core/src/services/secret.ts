import { eq } from 'drizzle-orm';
import { hex } from '../crypto.js';
import { hkMeta } from '../schema.js';
import type { ServiceContext } from './context.js';

/** Keyed hashing with the per-instance secret from `hk_meta` (created by the first migration). */
export interface InstanceKey {
  hmacHex(value: string): Promise<string>;
}

/** Loads the instance secret once and keeps the imported key; a failed load is retried next time. */
export function instanceKey(svc: ServiceContext): InstanceKey {
  let key: ReturnType<typeof crypto.subtle.importKey> | null = null;
  const load = async () => {
    const row = await svc.db.orm.select({ value: hkMeta.value }).from(hkMeta).where(eq(hkMeta.key, 'hmac_secret')).get();
    if (!row || !/^[0-9a-f]{64}$/.test(row.value)) throw new Error('housekey: instance secret missing from hk_meta');
    const bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) bytes[i] = parseInt(row.value.slice(i * 2, i * 2 + 2), 16);
    return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  };
  return {
    async hmacHex(value) {
      key ??= load().catch((err: unknown) => {
        key = null;
        throw err;
      });
      return hex(await crypto.subtle.sign('HMAC', await key, new TextEncoder().encode(value)));
    },
  };
}
