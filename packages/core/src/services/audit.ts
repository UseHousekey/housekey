import { desc } from 'drizzle-orm';
import { newId } from '../crypto';
import { hkAudit } from '../schema';
import type { ServiceContext } from './context';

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

export async function writeAudit(svc: ServiceContext, entry: AuditEntry): Promise<void> {
  await auditInsert(svc, entry);
}

export async function listAudit(svc: ServiceContext, limit = 200) {
  return svc.db.orm.select().from(hkAudit).orderBy(desc(hkAudit.at), desc(hkAudit.id)).limit(limit);
}
