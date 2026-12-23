import { eq, sql } from 'drizzle-orm';
import type { HkDb } from './db.js';
import { hkMeta } from './schema.js';

/** The `hk_meta` key of the time zone the admin's browser reported during setup. */
export const TIME_ZONE_META = 'time_zone';
export const DEFAULT_TIME_ZONE = 'UTC';

/** Where the instance time zone comes from: the `TIMEZONE` variable, setup, or neither (UTC). */
export type TimeZoneSource = 'variable' | 'setup' | 'default';

export interface InstanceTimeZone {
  zone: string;
  source: TimeZoneSource;
}

const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/;

/** The canonical name of an IANA time zone such as `Europe/Amsterdam`, or null when the runtime doesn't know it. */
export function canonicalTimeZone(value: unknown): string | null {
  if (typeof value !== 'string' || !ZONE_NAME.test(value.trim())) return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value.trim() }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let format = formatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(zone, format);
  }
  return format;
}

/** The wall-clock date (`YYYY-MM-DD`) and minute of the day at `at` in `zone`; daylight saving time comes from `Intl`. */
export function localTime(at: number, zone: string): { date: string; minutes: number } {
  const parts: Record<string, string> = {};
  for (const part of formatter(zone).formatToParts(new Date(at))) parts[part.type] = part.value;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export async function storedTimeZone(db: HkDb): Promise<string | null> {
  const row = await db.orm.select({ value: hkMeta.value }).from(hkMeta).where(eq(hkMeta.key, TIME_ZONE_META)).get();
  return row ? canonicalTimeZone(row.value) : null;
}

/** Stores the zone setup reported; a later setup (recovery) replaces it. */
export async function storeTimeZone(db: HkDb, zone: string): Promise<void> {
  await db.orm.run(sql`INSERT INTO ${hkMeta} (key, value) VALUES (${TIME_ZONE_META}, ${zone}) ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
}

/** The `TIMEZONE` variable when it is set, else the zone stored at setup, else UTC. */
export async function instanceTimeZone(db: HkDb, configured: string | null): Promise<InstanceTimeZone> {
  if (configured) return { zone: configured, source: 'variable' };
  const stored = await storedTimeZone(db);
  return stored ? { zone: stored, source: 'setup' } : { zone: DEFAULT_TIME_ZONE, source: 'default' };
}

/**
 * The same zone as `instanceTimeZone`, with the check against the runtime's time zone data put off
 * until the returned function is called: the first such check in an isolate loads that data, which
 * costs more CPU than the rest of a job tick, and most jobs never read their zone.
 */
export async function readInstanceTimeZone(db: HkDb, configured: () => string | null): Promise<() => InstanceTimeZone> {
  const row = await db.orm.select({ value: hkMeta.value }).from(hkMeta).where(eq(hkMeta.key, TIME_ZONE_META)).get();
  let resolved: InstanceTimeZone | null = null;
  return () => {
    if (resolved) return resolved;
    const variable = configured();
    const stored = variable || !row ? null : canonicalTimeZone(row.value);
    resolved = variable ? { zone: variable, source: 'variable' } : stored ? { zone: stored, source: 'setup' } : { zone: DEFAULT_TIME_ZONE, source: 'default' };
    return resolved;
  };
}
