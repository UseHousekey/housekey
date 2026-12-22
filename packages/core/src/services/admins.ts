import { hkPerson, hkPersonPermission, hkPersonRole, hkRole } from '../schema.js';
import type { ServiceContext } from './context.js';
import { SingleAdminError } from './errors.js';
import { effectivePermissions, parsePermissionList, type PermissionEffect, type PermissionOverride } from './permissions.js';

/** The framework's own permission: access to the admin section and the admin API. */
export const ADMIN_PERMISSION = 'admin';

interface PermissionGraph {
  enabled: Set<string>;
  rolePermissions: Map<string, string[]>;
  personRoles: Map<string, Set<string>>;
  overrides: Map<string, PermissionOverride[]>;
}

/** A change that could add or remove the `admin` permission, applied hypothetically before it is written. */
export type AdminChange =
  | { kind: 'role-permissions'; roleId: string; permissions: readonly string[] }
  | { kind: 'person-roles'; personId: string; roleIds: readonly string[] }
  | { kind: 'override'; personId: string; permission: string; effect: PermissionEffect | null }
  | { kind: 'disable'; personId: string }
  | { kind: 'delete'; personId: string }
  | { kind: 'enable'; personId: string };

async function loadGraph(svc: ServiceContext): Promise<PermissionGraph> {
  const { orm } = svc.db;
  const [people, roles, links, overrides] = await svc.db.batch([
    orm.select({ id: hkPerson.id, disabledAt: hkPerson.disabledAt }).from(hkPerson),
    orm.select({ id: hkRole.id, permissions: hkRole.permissions }).from(hkRole),
    orm.select({ personId: hkPersonRole.personId, roleId: hkPersonRole.roleId }).from(hkPersonRole),
    orm
      .select({ personId: hkPersonPermission.personId, permission: hkPersonPermission.permission, effect: hkPersonPermission.effect })
      .from(hkPersonPermission),
  ]);
  const graph: PermissionGraph = {
    enabled: new Set(people.filter((p) => p.disabledAt === null).map((p) => p.id)),
    rolePermissions: new Map(roles.map((r) => [r.id, parsePermissionList(r.permissions)])),
    personRoles: new Map(),
    overrides: new Map(),
  };
  for (const link of links) {
    if (!graph.personRoles.has(link.personId)) graph.personRoles.set(link.personId, new Set());
    graph.personRoles.get(link.personId)!.add(link.roleId);
  }
  for (const o of overrides) {
    if (!graph.overrides.has(o.personId)) graph.overrides.set(o.personId, []);
    graph.overrides.get(o.personId)!.push({ permission: o.permission, effect: o.effect });
  }
  return graph;
}

function admins(graph: PermissionGraph): Set<string> {
  const out = new Set<string>();
  for (const personId of graph.enabled) {
    const roleIds = [...(graph.personRoles.get(personId) ?? [])];
    const perms = effectivePermissions(
      roleIds.map((id) => graph.rolePermissions.get(id) ?? []),
      graph.overrides.get(personId) ?? [],
    );
    if (perms.includes(ADMIN_PERMISSION)) out.add(personId);
  }
  return out;
}

function apply(graph: PermissionGraph, change: AdminChange): PermissionGraph {
  const next: PermissionGraph = {
    enabled: new Set(graph.enabled),
    rolePermissions: new Map(graph.rolePermissions),
    personRoles: new Map(graph.personRoles),
    overrides: new Map(graph.overrides),
  };
  switch (change.kind) {
    case 'role-permissions':
      next.rolePermissions.set(change.roleId, [...change.permissions]);
      break;
    case 'person-roles':
      next.personRoles.set(change.personId, new Set(change.roleIds));
      break;
    case 'override': {
      const kept = (graph.overrides.get(change.personId) ?? []).filter((o) => o.permission !== change.permission);
      if (change.effect) kept.push({ permission: change.permission, effect: change.effect });
      next.overrides.set(change.personId, kept);
      break;
    }
    case 'disable':
    case 'delete':
      next.enabled.delete(change.personId);
      break;
    case 'enable':
      next.enabled.add(change.personId);
      break;
  }
  return next;
}

/** Enabled people who currently hold the `admin` permission (v1 allows exactly one). */
export async function adminHolders(svc: ServiceContext): Promise<string[]> {
  return [...admins(await loadGraph(svc))];
}

/**
 * The single place that guards the `admin` permission. Every write that can grant or remove it
 * (role permissions, role assignment, allow/deny overrides, disabling, enabling or deleting a person) calls this first.
 * Throws `SingleAdminError` when the change would give `admin` to a second person or take it from
 * the last one. The check reads before the write; with one admin making changes that is enough.
 */
export async function assertSingleAdmin(svc: ServiceContext, change: AdminChange): Promise<void> {
  const graph = await loadGraph(svc);
  const before = admins(graph);
  const after = admins(apply(graph, change));
  if (after.size > 1 && [...after].some((id) => !before.has(id))) {
    throw new SingleAdminError('Only one person can have the admin permission');
  }
  if (after.size === 0 && before.size > 0) {
    throw new SingleAdminError('The admin permission cannot be removed from the last admin');
  }
}
