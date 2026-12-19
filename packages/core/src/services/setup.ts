import { eq } from 'drizzle-orm';
import { hkSetup } from '../schema';
import type { ServiceContext } from './context';

export async function readSetupCompleted(svc: ServiceContext): Promise<boolean> {
  const row = await svc.db.orm.select({ completedAt: hkSetup.completedAt }).from(hkSetup).where(eq(hkSetup.id, 1)).get();
  return row?.completedAt != null;
}

/**
 * Setup-complete flag for one core instance (one isolate). Only `true` is cached, so reopening
 * setup for recovery (an SQL update) takes effect after the isolate is recycled, while `/setup`
 * itself always reads the database.
 */
export class SetupState {
  #complete = false;

  constructor(private readonly svc: ServiceContext) {}

  async isComplete(): Promise<boolean> {
    if (this.#complete) return true;
    this.#complete = await readSetupCompleted(this.svc);
    return this.#complete;
  }
}
