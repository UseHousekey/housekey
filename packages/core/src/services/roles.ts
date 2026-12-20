import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { newId } from '../crypto.js';
import type { HkBatchItems } from '../db.js';
import { hkPersonRole, hkRole } from '../schema.js';
import { assertSingleAdmin } from './admins.js';
import { auditInsert, auditInsertWhere } from './audit.js';
import type { ServiceContext } from './context.js';
import { ValidationError } from './errors.js';
import { assertPermissionString, parsePermissionList } from './permissions.js';

export interface Role {
  id: string;
  name: string;
  permissions: string[];
  createdAt: number;
}

function normalizeRoleName(name: unknown): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || trimmed.length > 64) throw new ValidationError('Role name must be 1 to 64 characters', 'role_name');
  return trimmed;
}

function normalizePermissions(permissions: unknown): string[] {
  if (!Array.isArray(permissions)) throw new ValidationError('Permissions must be a list');
  for (const p of permissions) {
    if (typeof p !== 'string') throw new ValidationError('Permissions must be strings');
    assertPermissionString(p);
  }
  return [...new Set(permissions as string[])].sort();
}

async function assertNameFree(svc: ServiceContext, name: string, exceptId?: string): Promise<void> {
  const clash = await svc.db.orm
    .select({ id: hkRole.id })
    .from(hkRole)
    .where(exceptId ? and(eq(hkRole.name, name), ne(hkRole.id, exceptId)) : eq(hkRole.name, name))
    .get();
  if (clash) throw new ValidationError(`A role named "${name}" already exists`, 'role_name_taken');
}

export async function createRole(
  svc: ServiceContext,
  input: { name: string; permissions: readonly string[] },
  actorPersonId: string | null = null,
): Promise<Role> {
  const role: Role = {
    id: newId(svc.random),
    name: normalizeRoleName(input.name),
    permissions: normalizePermissions(input.permissions),
    createdAt: svc.clock(),
  };
  await assertNameFree(svc, role.name);
  await svc.db.batch([
    svc.db.orm.insert(hkRole).values({ ...role, permissions: JSON.stringify(role.permissions) }),
    auditInsert(svc, { actorPersonId, action: 'role.create', target: role.id, detail: { name: role.name, permissions: role.permissions } }),
  ]);
  return role;
}

export async function listRoles(svc: ServiceContext): Promise<Role[]> {
  const rows = await svc.db.orm.select().from(hkRole).orderBy(hkRole.name);
  return rows.map((r) => ({ ...r, permissions: parsePermissionList(r.permissions) }));
}

export async function getRoleByName(svc: ServiceContext, name: string): Promise<Role | null> {
  const row = await svc.db.orm.select().from(hkRole).where(eq(hkRole.name, name)).get();
  return row ? { ...row, permissions: parsePermissionList(row.permissions) } : null;
}

export async function updateRole(
  svc: ServiceContext,
  id: string,
  input: { name?: string; permissions?: readonly string[] },
  actorPersonId: string | null = null,
): Promise<boolean> {
  const values: Partial<typeof hkRole.$inferInsert> = {};
  const detail: Record<string, unknown> = {};
  if (input.name !== undefined) {
    values.name = detail.name = normalizeRoleName(input.name);
    await assertNameFree(svc, values.name, id);
  }
  if (input.permissions !== undefined) {
    const permissions = normalizePermissions(input.permissions);
    await assertSingleAdmin(svc, { kind: 'role-permissions', roleId: id, permissions });
    values.permissions = JSON.stringify(permissions);
    detail.permissions = permissions;
  }
  if (Object.keys(values).length === 0) return true;
  const [, rows] = await svc.db.batch([
    auditInsertWhere(svc, { actorPersonId, action: 'role.update', target: id, detail }, sql`EXISTS (SELECT 1 FROM ${hkRole} WHERE ${hkRole.id} = ${id})`),
    svc.db.orm.update(hkRole).set(values).where(eq(hkRole.id, id)).returning({ id: hkRole.id }),
  ]);
  return rows.length > 0;
}

export async function rolesOf(svc: ServiceContext, personId: string): Promise<string[]> {
  const rows = await svc.db.orm.select({ roleId: hkPersonRole.roleId }).from(hkPersonRole).where(eq(hkPersonRole.personId, personId));
  return rows.map((r) => r.roleId);
}

/**
 * Sets exactly which roles a person has. Unknown role ids are a validation error; each added or
 * removed role is audited.
 */
export async function setPersonRoles(
  svc: ServiceContext,
  personId: string,
  roleIds: readonly string[],
  actorPersonId: string | null = null,
): Promise<void> {
  const wanted = [...new Set(roleIds)];
  if (wanted.some((id) => typeof id !== 'string')) throw new ValidationError('Role ids must be strings');
  if (wanted.length > 0) {
    const known = await svc.db.orm.select({ id: hkRole.id }).from(hkRole).where(inArray(hkRole.id, wanted));
    if (known.length !== wanted.length) throw new ValidationError('Unknown role', 'unknown_role');
  }
  const current = await rolesOf(svc, personId);
  const added = wanted.filter((id) => !current.includes(id));
  const removed = current.filter((id) => !wanted.includes(id));
  if (added.length === 0 && removed.length === 0) return;
  await assertSingleAdmin(svc, { kind: 'person-roles', personId, roleIds: wanted });
  const statements = [
    ...added.flatMap((roleId) => [
      svc.db.orm.insert(hkPersonRole).values({ personId, roleId }).onConflictDoNothing(),
      auditInsert(svc, { actorPersonId, action: 'role.assign', target: personId, detail: { roleId } }),
    ]),
    ...removed.flatMap((roleId) => [
      svc.db.orm.delete(hkPersonRole).where(and(eq(hkPersonRole.personId, personId), eq(hkPersonRole.roleId, roleId))),
      auditInsert(svc, { actorPersonId, action: 'role.unassign', target: personId, detail: { roleId } }),
    ]),
  ];
  await svc.db.batch(statements as unknown as HkBatchItems);
}

export async function assignRole(svc: ServiceContext, personId: string, roleId: string, actorPersonId: string | null = null) {
  const current = await rolesOf(svc, personId);
  if (current.includes(roleId)) return;
  await setPersonRoles(svc, personId, [...current, roleId], actorPersonId);
}

export async function unassignRole(svc: ServiceContext, personId: string, roleId: string, actorPersonId: string | null = null) {
  const current = await rolesOf(svc, personId);
  if (!current.includes(roleId)) return;
  await setPersonRoles(svc, personId, current.filter((id) => id !== roleId), actorPersonId);
}
