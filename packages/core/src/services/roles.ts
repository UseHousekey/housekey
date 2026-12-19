import { and, eq } from 'drizzle-orm';
import { newId } from '../crypto';
import { hkPersonRole, hkRole } from '../schema';
import { auditInsert } from './audit';
import type { ServiceContext } from './context';
import { ValidationError } from './people';
import { assertPermissionString, parsePermissionList } from './permissions';

export interface Role {
  id: string;
  name: string;
  permissions: string[];
  createdAt: number;
}

function normalizeRoleName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 64) throw new ValidationError('Role name must be 1 to 64 characters');
  return trimmed;
}

function normalizePermissions(permissions: readonly string[]): string[] {
  for (const p of permissions) assertPermissionString(p);
  return [...new Set(permissions)].sort();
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
  if (input.name !== undefined) values.name = normalizeRoleName(input.name);
  if (input.permissions !== undefined) values.permissions = JSON.stringify(normalizePermissions(input.permissions));
  if (Object.keys(values).length === 0) return true;
  const [rows] = await svc.db.batch([
    svc.db.orm.update(hkRole).set(values).where(eq(hkRole.id, id)).returning({ id: hkRole.id }),
    auditInsert(svc, { actorPersonId, action: 'role.update', target: id, detail: { ...input } }),
  ]);
  return rows.length > 0;
}

export async function assignRole(svc: ServiceContext, personId: string, roleId: string, actorPersonId: string | null = null) {
  await svc.db.batch([
    svc.db.orm.insert(hkPersonRole).values({ personId, roleId }).onConflictDoNothing(),
    auditInsert(svc, { actorPersonId, action: 'role.assign', target: personId, detail: { roleId } }),
  ]);
}

export async function unassignRole(svc: ServiceContext, personId: string, roleId: string, actorPersonId: string | null = null) {
  await svc.db.batch([
    svc.db.orm.delete(hkPersonRole).where(and(eq(hkPersonRole.personId, personId), eq(hkPersonRole.roleId, roleId))),
    auditInsert(svc, { actorPersonId, action: 'role.unassign', target: personId, detail: { roleId } }),
  ]);
}
