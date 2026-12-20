import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { newId } from '../crypto.js';
import { hkAudit, hkPerson, hkPersonPermission, hkPersonRole, hkRole, hkSession } from '../schema.js';
import { auditInsertWhere } from './audit.js';
import type { ServiceContext } from './context.js';
import { ValidationError } from './errors.js';
import { parseSettings } from './people.js';
import { effectivePermissions, parsePermissionList } from './permissions.js';
import type { ActiveSession, SessionPerson } from './sessions.js';

export interface ViewAsTarget {
  person: SessionPerson;
  permissions: string[];
}

/** Loads the person an admin views as (one batch); null when unknown or disabled. */
export async function loadViewAsTarget(svc: ServiceContext, personId: string): Promise<ViewAsTarget | null> {
  const { orm } = svc.db;
  const [people, roles, overrides] = await svc.db.batch([
    orm.select().from(hkPerson).where(eq(hkPerson.id, personId)),
    orm
      .select({ permissions: hkRole.permissions })
      .from(hkPersonRole)
      .innerJoin(hkRole, eq(hkRole.id, hkPersonRole.roleId))
      .where(eq(hkPersonRole.personId, personId)),
    orm
      .select({ permission: hkPersonPermission.permission, effect: hkPersonPermission.effect })
      .from(hkPersonPermission)
      .where(eq(hkPersonPermission.personId, personId)),
  ]);
  const person = people[0];
  if (!person || person.disabledAt !== null) return null;
  return {
    person: { id: person.id, name: person.name, appId: person.appId, settings: parseSettings(person.settings) },
    permissions: effectivePermissions(
      roles.map((r) => parsePermissionList(r.permissions)),
      overrides,
    ),
  };
}

/**
 * Starts viewing as another (enabled) person on the admin's own session. Switching from another
 * target records the end of the previous view-as first.
 */
export async function startViewAs(svc: ServiceContext, session: ActiveSession, targetId: unknown): Promise<boolean> {
  if (typeof targetId !== 'string' || targetId === session.personId) throw new ValidationError('Pick another person', 'pick_another_person');
  const enabled = sql`EXISTS (SELECT 1 FROM ${hkPerson} WHERE ${hkPerson.id} = ${targetId} AND ${hkPerson.disabledAt} IS NULL)`;
  const [, rows] = await svc.db.batch([
    svc.db.orm.run(sql`INSERT INTO ${hkAudit} (id, at, actor_person_id, action, target, detail)
      SELECT ${newId(svc.random)}, ${svc.clock()}, ${session.personId}, 'view_as.exit', view_as_person_id, '{"via":"switch"}'
      FROM ${hkSession} WHERE id = ${session.id} AND view_as_person_id IS NOT NULL AND ${enabled}`),
    svc.db.orm
      .update(hkSession)
      .set({ viewAsPersonId: targetId })
      .where(and(eq(hkSession.id, session.id), isNull(hkSession.revokedAt), enabled))
      .returning({ id: hkSession.id }),
    auditInsertWhere(svc, { actorPersonId: session.personId, action: 'view_as.start', target: targetId }, enabled),
  ]);
  return rows.length > 0;
}

/** Ends view-as on the admin's own session; audited only when it was active. */
export async function exitViewAs(svc: ServiceContext, session: ActiveSession): Promise<boolean> {
  const active = and(eq(hkSession.id, session.id), isNotNull(hkSession.viewAsPersonId));
  const [, rows] = await svc.db.batch([
    svc.db.orm.run(sql`INSERT INTO ${hkAudit} (id, at, actor_person_id, action, target, detail)
      SELECT ${newId(svc.random)}, ${svc.clock()}, ${session.personId}, 'view_as.exit', view_as_person_id, ${JSON.stringify({ via: 'admin' })}
      FROM ${hkSession} WHERE ${active}`),
    svc.db.orm.update(hkSession).set({ viewAsPersonId: null }).where(active).returning({ id: hkSession.id }),
  ]);
  return rows.length > 0;
}
