import { and, eq, sql } from 'drizzle-orm';
import { hkPerson, hkPersonPermission, hkPersonRole, hkRole } from '../schema.js';
import { assertSingleAdmin } from './admins.js';
import { auditInsert, auditInsertWhere } from './audit.js';
import type { ServiceContext } from './context.js';
import { ValidationError } from './errors.js';

export const PERMISSION_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/;

export type PermissionEffect = 'allow' | 'deny';

export interface PermissionOverride {
  permission: string;
  effect: PermissionEffect;
}

export function assertPermissionString(permission: string): void {
  if (!PERMISSION_PATTERN.test(permission)) throw new ValidationError(`Invalid permission: ${permission}`, 'invalid_permission');
}

export function parsePermissionList(text: string): string[] {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

/** Effective permissions = (union of role permissions ∪ person allows) − person denies. Deny wins. Sorted. */
export function effectivePermissions(rolePermissions: readonly (readonly string[])[], overrides: readonly PermissionOverride[]): string[] {
  const result = new Set<string>();
  for (const list of rolePermissions) for (const p of list) result.add(p);
  for (const o of overrides) if (o.effect === 'allow') result.add(o.permission);
  for (const o of overrides) if (o.effect === 'deny') result.delete(o.permission);
  return [...result].sort();
}

/** Effective permissions of a person read from the database; a disabled or unknown person has none. */
export async function getEffectivePermissions(svc: ServiceContext, personId: string): Promise<string[]> {
  const [people, roles, overrides] = await svc.db.batch([
    svc.db.orm.select({ disabledAt: hkPerson.disabledAt }).from(hkPerson).where(eq(hkPerson.id, personId)),
    svc.db.orm
      .select({ permissions: hkRole.permissions })
      .from(hkPersonRole)
      .innerJoin(hkRole, eq(hkRole.id, hkPersonRole.roleId))
      .where(eq(hkPersonRole.personId, personId)),
    svc.db.orm
      .select({ permission: hkPersonPermission.permission, effect: hkPersonPermission.effect })
      .from(hkPersonPermission)
      .where(eq(hkPersonPermission.personId, personId)),
  ]);
  const person = people[0];
  if (!person || person.disabledAt !== null) return [];
  return effectivePermissions(
    roles.map((r) => parsePermissionList(r.permissions)),
    overrides,
  );
}

export async function setPermissionOverride(
  svc: ServiceContext,
  personId: string,
  permission: string,
  effect: PermissionEffect,
  actorPersonId: string | null = null,
): Promise<void> {
  assertPermissionString(permission);
  if (effect !== 'allow' && effect !== 'deny') throw new ValidationError('Effect must be "allow" or "deny"');
  await assertSingleAdmin(svc, { kind: 'override', personId, permission, effect });
  await svc.db.batch([
    svc.db.orm
      .insert(hkPersonPermission)
      .values({ personId, permission, effect })
      .onConflictDoUpdate({ target: [hkPersonPermission.personId, hkPersonPermission.permission], set: { effect } }),
    auditInsert(svc, { actorPersonId, action: 'permission.override', target: personId, detail: { permission, effect } }),
  ]);
}

export async function removePermissionOverride(
  svc: ServiceContext,
  personId: string,
  permission: string,
  actorPersonId: string | null = null,
): Promise<boolean> {
  await assertSingleAdmin(svc, { kind: 'override', personId, permission, effect: null });
  const match = and(eq(hkPersonPermission.personId, personId), eq(hkPersonPermission.permission, permission));
  const [, rows] = await svc.db.batch([
    auditInsertWhere(
      svc,
      { actorPersonId, action: 'permission.override_remove', target: personId, detail: { permission } },
      sql`EXISTS (SELECT 1 FROM ${hkPersonPermission} WHERE ${match})`,
    ),
    svc.db.orm.delete(hkPersonPermission).where(match).returning({ permission: hkPersonPermission.permission }),
  ]);
  return rows.length > 0;
}

export async function listOverrides(svc: ServiceContext, personId: string): Promise<PermissionOverride[]> {
  return svc.db.orm
    .select({ permission: hkPersonPermission.permission, effect: hkPersonPermission.effect })
    .from(hkPersonPermission)
    .where(eq(hkPersonPermission.personId, personId))
    .orderBy(hkPersonPermission.permission);
}
