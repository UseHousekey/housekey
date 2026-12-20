import { desc, sql, type SQL } from 'drizzle-orm';
import { newId } from '../crypto.js';
import { hkAudit } from '../schema.js';
import type { ServiceContext } from './context.js';

export interface AuditEntry {
  actorPersonId: string | null;
  action: string;
  target?: string | null;
  /** Never put tokens or codes in here. */
  detail?: Record<string, unknown>;
}

/** Builds the audit insert without running it, so callers can put it in the same batch as the change. */
export function auditInsert(svc: ServiceContext, entry: AuditEntry) {
  return svc.db.orm.insert(hkAudit).values({
    id: newId(svc.random),
    at: svc.clock(),
    actorPersonId: entry.actorPersonId,
    action: entry.action,
    target: entry.target ?? null,
    detail: JSON.stringify(entry.detail ?? {}),
  });
}

/**
 * An audit insert that only writes when `condition` holds. Put it in a batch right before the change,
 * with the change's own WHERE clause as the condition, so a change that matches nothing is not audited.
 */
export function auditInsertWhere(svc: ServiceContext, entry: AuditEntry, condition: SQL) {
  return svc.db.orm.run(sql`INSERT INTO ${hkAudit} (id, at, actor_person_id, action, target, detail)
    SELECT ${newId(svc.random)}, ${svc.clock()}, ${entry.actorPersonId}, ${entry.action}, ${entry.target ?? null}, ${JSON.stringify(entry.detail ?? {})}
    WHERE ${condition}`);
}

export async function writeAudit(svc: ServiceContext, entry: AuditEntry): Promise<void> {
  await auditInsert(svc, entry);
}

export async function listAudit(svc: ServiceContext, limit = 200) {
  return svc.db.orm.select().from(hkAudit).orderBy(desc(hkAudit.at), sql`${hkAudit}.rowid DESC`).limit(limit);
}
