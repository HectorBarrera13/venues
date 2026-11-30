import { COLLECTIONS, disconnectDatabase, getDb, getClient } from '../../../src/database/mongo';

/** Empties every collection the service owns. Integration suites start from a blank store. */
export async function resetDatabase(): Promise<void> {
  const db = getDb();
  await db.collection(COLLECTIONS.mapVersions).deleteMany({});
  await db.collection(COLLECTIONS.venues).deleteMany({});
  await db.collection(COLLECTIONS.venueOwners).deleteMany({});
}

export { getDb, getClient, disconnectDatabase };
