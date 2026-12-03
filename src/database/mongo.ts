import path from 'node:path';
import dotenv from 'dotenv';
import { Db, MongoClient } from 'mongodb';
import { attachMongoMetrics } from '../observability/mongoMetrics';

dotenv.config({
  path: path.resolve(process.cwd(), process.env.NODE_ENV === 'test' ? '.env.test' : '.env'),
});

/** Collections owned by the venue service (replaces prisma/schema.prisma as the store contract). */
export const COLLECTIONS = {
  venues: 'venues',
  venueOwners: 'venue_owners',
  mapVersions: 'map_versions',
} as const;

let instance: MongoClient | undefined;

/**
 * Lazily creates the shared MongoClient. The driver only connects on the first
 * operation, so importing this module never requires a live database.
 */
export function getClient(): MongoClient {
  if (!instance) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error('DATABASE_URL is not set — copy .env.example to .env (a single standalone mongodb:// instance is enough, see ADR-002)');
    }
    instance = new MongoClient(url, { monitorCommands: true });
    attachMongoMetrics(instance);
  }
  return instance;
}

/** The database named in DATABASE_URL (e.g. `venue_db`). */
export function getDb(): Db {
  return getClient().db();
}

/** Opens the pooled connection; used on boot and by the connectivity scripts. */
export async function connectDatabase(): Promise<Db> {
  const client = getClient();
  await client.connect();
  return client.db();
}

export async function disconnectDatabase(): Promise<void> {
  if (instance) {
    await instance.close();
  }
}
