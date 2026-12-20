import type { RandomBytes } from '../crypto.js';
import type { HkDb } from '../db.js';

/** What every service function needs: the database port, a clock and a random source. */
export interface ServiceContext {
  db: HkDb;
  clock: () => number;
  random: RandomBytes;
}

export const DAY_MS = 24 * 60 * 60 * 1000;
