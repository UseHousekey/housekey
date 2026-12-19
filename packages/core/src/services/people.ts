import { and, eq, isNull } from 'drizzle-orm';
import { newId } from '../crypto';
import { hkInvite, hkPerson, hkSession } from '../schema';
import { auditInsert } from './audit';
import type { ServiceContext } from './context';

export const MAX_SETTINGS_BYTES = 8192;
export const MAX_NAME_LENGTH = 100;

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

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

export function normalizeName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new ValidationError('Name is required');
  if (trimmed.length > MAX_NAME_LENGTH) throw new ValidationError(`Name is longer than ${MAX_NAME_LENGTH} characters`);
  return trimmed;
}

/** Serialises settings, enforcing a JSON object of at most 8 KB in UTF-8. */
export function serializeSettings(settings: unknown): string {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new ValidationError('Settings must be a JSON object');
  }
  const text = JSON.stringify(settings);
  if (new TextEncoder().encode(text).byteLength > MAX_SETTINGS_BYTES) {
    throw new ValidationError(`Settings exceed ${MAX_SETTINGS_BYTES} bytes`);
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
    auditInsert(svc, { actorPersonId, action: 'person.create', target: row.id }),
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
  const [rows] = await svc.db.batch([
    svc.db.orm.update(hkPerson).set(values).where(eq(hkPerson.id, id)).returning({ id: hkPerson.id }),
    auditInsert(svc, { actorPersonId, action, target: id, detail }),
  ]);
  return rows.length > 0;
}

export async function renamePerson(svc: ServiceContext, id: string, name: string, actorPersonId: string | null = null) {
  return updatePerson(svc, id, { name: normalizeName(name) }, 'person.rename', actorPersonId);
}

export async function setPersonApp(svc: ServiceContext, id: string, appId: string | null, actorPersonId: string | null = null) {
  return updatePerson(svc, id, { appId }, 'person.app', actorPersonId, { appId });
}

export async function setPersonSettings(svc: ServiceContext, id: string, settings: unknown, actorPersonId: string | null = null) {
  return updatePerson(svc, id, { settings: serializeSettings(settings) }, 'settings.update', actorPersonId);
}

/** Disables a person and ends all their sessions and live invites, atomically. */
export async function disablePerson(svc: ServiceContext, id: string, actorPersonId: string | null = null): Promise<boolean> {
  const now = svc.clock();
  const [rows] = await svc.db.batch([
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
    auditInsert(svc, { actorPersonId, action: 'person.disable', target: id }),
  ]);
  return rows.length > 0;
}
