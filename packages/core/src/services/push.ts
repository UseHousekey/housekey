import { eq, sql } from 'drizzle-orm';
import type { PushSubscriptionInput } from '../push.js';
import { hkMeta, hkPushSubscription } from '../schema.js';
import type { ServiceContext } from './context.js';

/**
 * Stores the push subscription of a session, replacing the one it had. An endpoint another session
 * held moves to this one: the browser has one subscription per site, so the newest sign-in on the
 * device owns it. Also records the instance origin, which push services get as the VAPID subject;
 * an `https:` origin is never replaced by another kind (a development address on `http://localhost`).
 */
export async function saveSubscription(
  svc: ServiceContext,
  session: { id: string; personId: string },
  subscription: PushSubscriptionInput,
  origin: string,
  originMeta: string,
): Promise<void> {
  const now = svc.clock();
  const { orm } = svc.db;
  await svc.db.batch([
    orm.run(sql`INSERT INTO ${hkMeta} (key, value) VALUES (${originMeta}, ${origin})
      ON CONFLICT (key) DO UPDATE SET value = excluded.value
      WHERE value <> excluded.value AND (value NOT LIKE 'https:%' OR excluded.value LIKE 'https:%')`),
    orm.run(sql`DELETE FROM ${hkPushSubscription} WHERE endpoint = ${subscription.endpoint} AND session_id <> ${session.id}`),
    orm.run(sql`INSERT INTO ${hkPushSubscription} (session_id, person_id, endpoint, p256dh, auth, created_at, last_delivered_at, failure_count)
      VALUES (${session.id}, ${session.personId}, ${subscription.endpoint}, ${subscription.p256dh}, ${subscription.auth}, ${now}, NULL, 0)
      ON CONFLICT (session_id) DO UPDATE SET person_id = excluded.person_id, endpoint = excluded.endpoint, p256dh = excluded.p256dh, auth = excluded.auth,
        created_at = CASE WHEN endpoint = excluded.endpoint THEN created_at ELSE excluded.created_at END,
        last_delivered_at = CASE WHEN endpoint = excluded.endpoint THEN last_delivered_at ELSE NULL END,
        failure_count = CASE WHEN endpoint = excluded.endpoint THEN failure_count ELSE 0 END`),
  ]);
}

export async function deleteSubscription(svc: ServiceContext, sessionId: string): Promise<boolean> {
  const rows = await svc.db.orm.delete(hkPushSubscription).where(eq(hkPushSubscription.sessionId, sessionId)).returning({ id: hkPushSubscription.sessionId });
  return rows.length > 0;
}
