import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connectDatabase, disconnectDatabase } from '../../../src/database/mongo';
import { ensureIndexes } from '../../../src/database/indexes';

/**
 * Global setup of `npm run test:integration` (VEN-701/VEN-704).
 *
 * - When INTEGRATION_DATABASE_URL is set (CI, or `npm run docker:up`), the
 *   suite runs against that replica set — the same mongo:7.0 rs0 as compose.
 * - Otherwise it boots a throw-away single-node replica set in memory, so the
 *   suite also runs on machines without Docker.
 *
 * With the native driver there is no schema to push: collections appear on
 * first write, and provisioning is the service's own boot contract — the API
 * ensures its indexes before listening (`src/server.ts`). This setup mirrors
 * that step so integration tests run against a provisioned store even though
 * they exercise the app without `server.ts`.
 */
const MONGO_VERSION = '7.0.14';
const DATABASE = 'venue_db_integration';

export default async function globalSetup(): Promise<void> {
  let url = process.env.INTEGRATION_DATABASE_URL;

  if (!url) {
    const replSet = await MongoMemoryReplSet.create({
      binary: { version: MONGO_VERSION },
      replSet: { count: 1, name: 'rs0', storageEngine: 'wiredTiger' },
    });
    (globalThis as { __VENUES_MONGO__?: MongoMemoryReplSet }).__VENUES_MONGO__ = replSet;
    url = replSet.getUri(DATABASE);
  }

  // Inherited by the test process: src/database/mongo.ts reads DATABASE_URL
  // lazily on first use and dotenv never overrides a variable that is set.
  process.env.DATABASE_URL = url;

  // Mirror the boot path: connect, ensure the index contract, disconnect.
  // The client here is separate from the one test workers create lazily.
  const db = await connectDatabase();
  try {
    await ensureIndexes(db);
  } finally {
    await disconnectDatabase();
  }
}
