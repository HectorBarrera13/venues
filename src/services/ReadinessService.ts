import type { Db } from 'mongodb';
import { getDb } from '../database/mongo';

/** Minimal store surface the readiness probe needs from the venue database. */
export type VenueStoreConnection = Pick<Db, 'command'>;

/**
 * Milliseconds the probe waits before declaring the venue store unreachable.
 * Orchestrators use short readiness timeouts, so a store that accepts the
 * connection but never answers must not hold the probe open.
 */
const DEFAULT_TIMEOUT_MS = 2000;

export class ReadinessService {
  constructor(
    private readonly injected?: VenueStoreConnection,
    private readonly timeoutMs: number = DEFAULT_TIMEOUT_MS
  ) {}

  private get client(): VenueStoreConnection {
    return this.injected ?? getDb();
  }

  async checkVenueStore(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const timeout = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), this.timeoutMs);
      });
      const ping = Promise.resolve(this.client.command({ ping: 1 })).then(() => true);

      return await Promise.race([ping, timeout]);
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export const readinessService = new ReadinessService();

export default readinessService;
