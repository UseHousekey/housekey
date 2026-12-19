import { inArray, sql } from 'drizzle-orm';
import { hkRate } from '../schema';
import type { ServiceContext } from './context';

export const RATE_WINDOW_MS = 60 * 60 * 1000;

export interface RateCount {
  count: number;
  windowStart: number;
}

/** Current counts for the given keys; rows from an expired window count as zero. */
export async function readRates(svc: ServiceContext, keys: string[]): Promise<Map<string, RateCount>> {
  const now = svc.clock();
  const rows = await svc.db.orm.select().from(hkRate).where(inArray(hkRate.key, keys));
  const out = new Map<string, RateCount>();
  for (const row of rows) {
    if (row.windowStart > now - RATE_WINDOW_MS) out.set(row.key, { count: row.count, windowStart: row.windowStart });
  }
  return out;
}

/** Seconds until a full window that started at `windowStart` is over (at least 1). */
export function retryAfterSeconds(svc: ServiceContext, windowStart: number): number {
  return Math.max(1, Math.ceil((windowStart + RATE_WINDOW_MS - svc.clock()) / 1000));
}

/** Upsert that adds one to a key's fixed one-hour window, starting a new window when the old one is over. */
export function incrementRate(svc: ServiceContext, key: string) {
  const now = svc.clock();
  const expired = now - RATE_WINDOW_MS;
  return svc.db.orm.run(sql`INSERT INTO ${hkRate} (key, window_start, count) VALUES (${key}, ${now}, 1)
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN window_start <= ${expired} THEN 1 ELSE count + 1 END,
      window_start = CASE WHEN window_start <= ${expired} THEN ${now} ELSE window_start END`);
}

/**
 * Rate-limit bucket for a client address: IPv4 by full address, IPv6 by /64 (one household or
 * phone usually owns a whole /64), `unknown` when the adapter has no address.
 */
export function ipBucket(ip: string | null): string {
  if (!ip) return 'unknown';
  const value = ip.trim().toLowerCase();
  if (!value.includes(':')) return value;
  const groups = expandIpv6(value);
  if (!groups) return value;
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (mapped) return `${groups[6]! >> 8}.${groups[6]! & 255}.${groups[7]! >> 8}.${groups[7]! & 255}`;
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}

function expandIpv6(value: string): number[] | null {
  let address = value.split('%')[0]!;
  let embedded: [number, number] | null = null;
  const v4 = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (v4) {
    const b = v4.slice(2).map(Number);
    if (b.some((n) => n > 255)) return null;
    embedded = [(b[0]! << 8) | b[1]!, (b[2]! << 8) | b[3]!];
    address = `${v4[1]}0:0`;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) => (part ? part.split(':') : []).map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - rest.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...head, ...Array<number>(missing).fill(0), ...rest];
  if (groups.some((g) => Number.isNaN(g))) return null;
  if (embedded) [groups[6], groups[7]] = embedded;
  return groups;
}
