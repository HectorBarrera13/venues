import { randomUUID } from 'node:crypto';
import type { ClientSession, Collection, Db, MongoClient } from 'mongodb';
import { COLLECTIONS } from './mongo';
import type { VenueOwnerDocument } from './documents';

/**
 * Proves that the venue store accepts multi-document transactions (VEN-701).
 *
 * MongoDB only supports transactions on a replica set; on a standalone server
 * transactions fail, and the seat-map save (VEN-203) would lose its atomicity
 * guarantee. This check writes probe documents only, which are always removed
 * before returning.
 */
export interface TransactionCheckResult {
  /** Replica set name reported by the server (`hello.setName`). */
  replicaSet: string;
  /** A committed transaction left its write behind. */
  committed: boolean;
  /** A transaction that threw left nothing behind. */
  rolledBack: boolean;
}

/** Smallest client surface the check needs, so tests can fake commit/rollback. */
export type TransactionCheckClient = Pick<MongoClient, 'db' | 'startSession'>;

/** Prefix of the probe owners, so a crashed run can always be cleaned up. */
export const PROBE_ID_PREFIX = 'tx-probe-';

class ForcedRollback extends Error {
  constructor() {
    super('forced rollback (transaction check)');
    this.name = 'ForcedRollback';
  }
}

export async function checkTransactions(client: TransactionCheckClient): Promise<TransactionCheckResult> {
  const db: Db = client.db();
  const hello = (await db.command({ hello: 1 })) as { setName?: unknown };
  if (typeof hello.setName !== 'string' || !hello.setName) {
    throw new Error('MongoDB is not running as a replica set: transactions are unavailable (see compose.yaml)');
  }

  const owners: Collection<VenueOwnerDocument> = db.collection(COLLECTIONS.venueOwners);
  const committedId = `${PROBE_ID_PREFIX}${randomUUID()}`;
  const rolledBackId = `${PROBE_ID_PREFIX}${randomUUID()}`;

  const inTransaction = async (body: (session: ClientSession) => Promise<void>): Promise<void> => {
    const session = client.startSession();
    try {
      await session.withTransaction(() => body(session));
    } finally {
      await session.endSession();
    }
  };

  try {
    await inTransaction(async (session) => {
      await owners.insertOne({ _id: committedId, name: 'transaction probe' }, { session });
    });
    const committed = (await owners.findOne({ _id: committedId })) !== null;

    try {
      await inTransaction(async (session) => {
        await owners.insertOne({ _id: rolledBackId, name: 'transaction probe' }, { session });
        throw new ForcedRollback();
      });
    } catch (error) {
      if (!(error instanceof ForcedRollback)) throw error;
    }
    const rolledBack = (await owners.findOne({ _id: rolledBackId })) === null;

    return { replicaSet: hello.setName, committed, rolledBack };
  } finally {
    await owners.deleteMany({ _id: { $regex: `^${PROBE_ID_PREFIX}` } });
  }
}
