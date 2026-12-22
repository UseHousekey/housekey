import { sql } from 'drizzle-orm';
import { hkAudit, hkChallenge, hkInvite, hkPairCode, hkPushSubscription, hkRate, hkSession } from '../schema.js';
import { SESSION_LIFETIME_MS } from './claim.js';
import { DAY_MS, type ServiceContext } from './context.js';
import { RATE_WINDOW_MS } from './rate.js';

export const ENDED_RETENTION_MS = 30 * DAY_MS;
export const AUDIT_KEEP_ROWS = 10_000;

/**
 * Deletes rows nobody needs any more, in one batch: expired challenges, expired or used pairing
 * codes older than an hour, finished rate-limit windows, push subscriptions of ended sessions, sessions and unused invites that ended more
 * than 30 days ago, used invites once no session from that time can still be live, and
 * all but the newest 10 000 audit rows. Runs after each successful step-up.
 */
export async function runHousekeeping(svc: ServiceContext): Promise<void> {
  const now = svc.clock();
  const ended = now - ENDED_RETENTION_MS;
  const { orm } = svc.db;
  await svc.db.batch([
    orm.run(sql`DELETE FROM ${hkChallenge} WHERE expires_at <= ${now}`),
    // Codes from the last hour still count towards the creation limit.
    orm.run(sql`DELETE FROM ${hkPairCode} WHERE (expires_at <= ${now} OR used_at IS NOT NULL) AND created_at <= ${now - RATE_WINDOW_MS}`),
    orm.run(sql`DELETE FROM ${hkRate} WHERE window_start <= ${now - RATE_WINDOW_MS}`),
    orm.run(sql`DELETE FROM ${hkPushSubscription} WHERE session_id NOT IN (SELECT id FROM ${hkSession} WHERE revoked_at IS NULL AND expires_at > ${now})`),
    orm.run(sql`DELETE FROM ${hkSession} WHERE revoked_at < ${ended} OR expires_at < ${ended}`),
    // A used link leads its person back into the app while they are signed in, so it is kept as long as a session lasts.
    orm.run(sql`DELETE FROM ${hkInvite} WHERE used_at < ${now - SESSION_LIFETIME_MS} OR (used_at IS NULL AND (revoked_at < ${ended} OR expires_at < ${ended}))`),
    orm.run(sql`DELETE FROM ${hkAudit} WHERE rowid NOT IN (SELECT rowid FROM ${hkAudit} ORDER BY at DESC, rowid DESC LIMIT ${AUDIT_KEEP_ROWS})`),
  ]);
}
