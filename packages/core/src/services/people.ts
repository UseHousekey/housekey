import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { newId } from '../crypto.js';
import { hkAudit, hkChallenge, hkInvite, hkPerson, hkPushSubscription, hkRate, hkSession } from '../schema.js';
import { assertSingleAdmin } from './admins.js';
import { auditInsert, auditInsertWhere } from './audit.js';
import type { ServiceContext } from './context.js';
import { ValidationError } from './errors.js';

export { ValidationError };

export const MAX_SETTINGS_BYTES = 8192;
export const MAX_NAME_LENGTH = 100;

export interface Person {
  id: string;
  name: string;
  appId: string | null;
  settings: Record<string, unknown>;
  createdAt: number;
  disabledAt: number | null;
}

type PersonRow = typeof hkPerson.$inferSelect;

export function parseSettings(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toPerson(row: PersonRow): Person {
  return { ...row, settings: parseSettings(row.settings) };
}

export function normalizeName(name: unknown): string {
  if (typeof name !== 'string') throw new ValidationError('Name is required', 'name_required');
  const trimmed = name.trim();
  if (!trimmed) throw new ValidationError('Name is required', 'name_required');
  if (trimmed.length > MAX_NAME_LENGTH) throw new ValidationError(`Name is longer than ${MAX_NAME_LENGTH} characters`, 'name_too_long');
  return trimmed;
}

/** Serialises settings, enforcing a JSON object of at most 8 KB in UTF-8. */
export function serializeSettings(settings: unknown): string {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new ValidationError('Settings must be a JSON object', 'settings_not_object');
  }
  const text = JSON.stringify(settings);
  if (new TextEncoder().encode(text).byteLength > MAX_SETTINGS_BYTES) {
    throw new ValidationError(`Settings exceed ${MAX_SETTINGS_BYTES} bytes`, 'settings_too_large');
  }
  return text;
}

export interface CreatePersonInput {
  name: string;
  appId?: string | null;
  settings?: Record<string, unknown>;
}

export async function createPerson(svc: ServiceContext, input: CreatePersonInput, actorPersonId: string | null = null): Promise<Person> {
  const row: PersonRow = {
    id: newId(svc.random),
    name: normalizeName(input.name),
    appId: input.appId ?? null,
    settings: serializeSettings(input.settings ?? {}),
    createdAt: svc.clock(),
    disabledAt: null,
  };
  await svc.db.batch([
    svc.db.orm.insert(hkPerson).values(row),
    auditInsert(svc, { actorPersonId, action: 'person.create', target: row.id, detail: { name: row.name } }),
  ]);
  return toPerson(row);
}

export async function getPerson(svc: ServiceContext, id: string): Promise<Person | null> {
  const row = await svc.db.orm.select().from(hkPerson).where(eq(hkPerson.id, id)).get();
  return row ? toPerson(row) : null;
}

export async function listPeople(svc: ServiceContext): Promise<Person[]> {
  const rows = await svc.db.orm.select().from(hkPerson).orderBy(hkPerson.name);
  return rows.map(toPerson);
}

async function updatePerson(
  svc: ServiceContext,
  id: string,
  values: Partial<PersonRow>,
  action: string,
  actorPersonId: string | null,
  detail?: Record<string, unknown>,
): Promise<boolean> {
  const exists = sql`EXISTS (SELECT 1 FROM ${hkPerson} WHERE ${hkPerson.id} = ${id})`;
  const [, rows] = await svc.db.batch([
    auditInsertWhere(svc, { actorPersonId, action, target: id, detail }, exists),
    svc.db.orm.update(hkPerson).set(values).where(eq(hkPerson.id, id)).returning({ id: hkPerson.id }),
  ]);
  return rows.length > 0;
}

export async function renamePerson(svc: ServiceContext, id: string, name: string, actorPersonId: string | null = null) {
  const normalized = normalizeName(name);
  return updatePerson(svc, id, { name: normalized }, 'person.rename', actorPersonId, { name: normalized });
}

export async function setPersonApp(svc: ServiceContext, id: string, appId: string | null, actorPersonId: string | null = null) {
  return updatePerson(svc, id, { appId }, 'person.app', actorPersonId, { appId });
}

export async function setPersonSettings(svc: ServiceContext, id: string, settings: unknown, actorPersonId: string | null = null) {
  return updatePerson(svc, id, { settings: serializeSettings(settings) }, 'settings.update', actorPersonId);
}

export interface PersonChanges {
  name?: string;
  appId?: string | null;
  settings?: unknown;
}

/**
 * Applies several changes to a person in one batch, each with its own audit row. Everything is
 * validated before anything is written, so a bad field leaves the person unchanged.
 */
export async function updatePersonFields(svc: ServiceContext, id: string, changes: PersonChanges, actorPersonId: string | null = null): Promise<boolean> {
  const values: Partial<PersonRow> = {};
  const audits: { action: string; detail?: Record<string, unknown> }[] = [];
  if (changes.name !== undefined) {
    values.name = normalizeName(changes.name);
    audits.push({ action: 'person.rename', detail: { name: values.name } });
  }
  if (changes.appId !== undefined) {
    values.appId = changes.appId;
    audits.push({ action: 'person.app', detail: { appId: changes.appId } });
  }
  if (changes.settings !== undefined) {
    values.settings = serializeSettings(changes.settings);
    audits.push({ action: 'settings.update' });
  }
  if (audits.length === 0) return (await getPerson(svc, id)) !== null;
  const exists = sql`EXISTS (SELECT 1 FROM ${hkPerson} WHERE ${hkPerson.id} = ${id})`;
  const results = await svc.db.batch([
    svc.db.orm.update(hkPerson).set(values).where(eq(hkPerson.id, id)).returning({ id: hkPerson.id }),
    ...audits.map((a) => auditInsertWhere(svc, { actorPersonId, action: a.action, target: id, detail: a.detail }, exists)),
  ] as never);
  return (results[0] as unknown[]).length > 0;
}

/**
 * Enables a disabled person again. Their old sessions and invites stay revoked, so they need a new
 * invite. Refused when they hold `admin` through their roles while someone else is the admin.
 */
export async function enablePerson(svc: ServiceContext, id: string, actorPersonId: string | null = null): Promise<boolean> {
  await assertSingleAdmin(svc, { kind: 'enable', personId: id });
  const disabled = sql`EXISTS (SELECT 1 FROM ${hkPerson} WHERE ${hkPerson.id} = ${id} AND ${hkPerson.disabledAt} IS NOT NULL)`;
  const [, rows] = await svc.db.batch([
    auditInsertWhere(svc, { actorPersonId, action: 'person.enable', target: id }, disabled),
    svc.db.orm
      .update(hkPerson)
      .set({ disabledAt: null })
      .where(and(eq(hkPerson.id, id), isNotNull(hkPerson.disabledAt)))
      .returning({ id: hkPerson.id }),
  ]);
  return rows.length > 0;
}

/** Audit actions whose detail can hold a person's name or a name they gave a device or passkey. */
const NAMED_AS_TARGET = ['person.create', 'person.rename'];
const NAMED_BY_ACTOR = ['passkey.add', 'pair.create', 'session.label'];

/**
 * Deletes a disabled person for good, in one batch that changes nothing when they were enabled again
 * meanwhile. The foreign keys remove their roles, overrides, sessions, invites, pairing codes,
 * passkeys and push subscriptions, and module rows that reference them (or clear the reference, for
 * shared data). Audit entries stay with the person's id only: names, device labels and user agents
 * are taken out of the entries about them.
 */
export async function deletePerson(svc: ServiceContext, id: string, actorPersonId: string | null = null): Promise<boolean> {
  await assertSingleAdmin(svc, { kind: 'delete', personId: id });
  const disabled = sql`EXISTS (SELECT 1 FROM ${hkPerson} WHERE ${hkPerson.id} = ${id} AND ${hkPerson.disabledAt} IS NOT NULL)`;
  const sessionsOf = sql`(SELECT ${hkSession.id} FROM ${hkSession} WHERE ${hkSession.personId} = ${id})`;
  const [, , , , , rows] = await svc.db.batch([
    svc.db.orm.run(sql`UPDATE ${hkAudit} SET detail = json_remove(detail, '$.name', '$.label', '$.userAgent')
      WHERE ${disabled} AND json_valid(detail) AND (
        (target = ${id} AND action IN (${sql.join(NAMED_AS_TARGET.map((a) => sql`${a}`), sql`, `)}))
        OR (actor_person_id = ${id} AND action IN (${sql.join(NAMED_BY_ACTOR.map((a) => sql`${a}`), sql`, `)}))
        OR (action = 'session.label' AND (target IN ${sessionsOf} OR json_extract(detail, '$.personId') = ${id})))`),
    svc.db.orm.run(sql`DELETE FROM ${hkChallenge} WHERE ${disabled} AND session_id IN ${sessionsOf}`),
    // The notification limit counts per module and person, in keys `notify:<module>:<person id>`.
    svc.db.orm.run(sql`DELETE FROM ${hkRate} WHERE ${disabled} AND key LIKE 'notify:%' AND substr(key, -length(${id}) - 1) = ':' || ${id}`),
    svc.db.orm.run(sql`INSERT INTO ${hkAudit} (id, at, actor_person_id, action, target, detail)
      SELECT lower(hex(randomblob(16))), ${svc.clock()}, person_id, 'view_as.exit', view_as_person_id, '{"via":"delete"}'
      FROM ${hkSession} WHERE view_as_person_id = ${id} AND ${disabled}`),
    auditInsertWhere(svc, { actorPersonId, action: 'person.delete', target: id }, disabled),
    svc.db.orm
      .delete(hkPerson)
      .where(and(eq(hkPerson.id, id), isNotNull(hkPerson.disabledAt)))
      .returning({ id: hkPerson.id }),
  ]);
  return rows.length > 0;
}

/** Disables a person and ends all their sessions and live invites, atomically. Never the last admin. */
export async function disablePerson(svc: ServiceContext, id: string, actorPersonId: string | null = null): Promise<boolean> {
  await assertSingleAdmin(svc, { kind: 'disable', personId: id });
  const now = svc.clock();
  const enabled = sql`EXISTS (SELECT 1 FROM ${hkPerson} WHERE ${hkPerson.id} = ${id} AND ${hkPerson.disabledAt} IS NULL)`;
  const [, rows] = await svc.db.batch([
    auditInsertWhere(svc, { actorPersonId, action: 'person.disable', target: id }, enabled),
    svc.db.orm
      .update(hkPerson)
      .set({ disabledAt: now })
      .where(and(eq(hkPerson.id, id), isNull(hkPerson.disabledAt)))
      .returning({ id: hkPerson.id }),
    svc.db.orm
      .update(hkSession)
      .set({ revokedAt: now })
      .where(and(eq(hkSession.personId, id), isNull(hkSession.revokedAt))),
    svc.db.orm
      .update(hkInvite)
      .set({ revokedAt: now })
      .where(and(eq(hkInvite.personId, id), isNull(hkInvite.usedAt), isNull(hkInvite.revokedAt))),
    svc.db.orm.update(hkSession).set({ viewAsPersonId: null }).where(eq(hkSession.viewAsPersonId, id)),
    svc.db.orm.delete(hkPushSubscription).where(eq(hkPushSubscription.personId, id)),
  ]);
  return rows.length > 0;
}
