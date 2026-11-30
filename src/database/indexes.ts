import { MongoServerError, type Collection, type Db, type Document, type IndexDescription } from 'mongodb';
import { COLLECTIONS } from './mongo';
import type { MapVersionDocument, VenueDocument } from './documents';

/**
 * Full index contract of the venue store. With the native driver there is no
 * schema to push: collections appear on first write, but these indexes must be
 * created once before serving traffic (`npm run db:indexes`), including the
 * ones the previous Prisma schema declared with @@index/@@unique.
 */
export const VENUE_INDEXES: IndexDescription[] = [
  { name: 'country_city', key: { country: 1, city: 1 } },
  { name: 'latestMapVersion', key: { latestMapVersion: 1 } },
  { name: 'nameNormalized', key: { nameNormalized: 1 } },
  { name: 'ownerId', key: { ownerId: 1 } },
  // 2dsphere backing for $geoNear search (C5).
  { name: 'venues_location_2dsphere', key: { location: '2dsphere' } },
  // Unique only among documents that actually carry an osmRef, so any number
  // of venues without an OpenStreetMap reference can coexist.
  {
    name: 'venues_osmRef_unique_partial',
    key: { osmRef: 1 },
    unique: true,
    partialFilterExpression: { osmRef: { $type: 'string' } },
  },
];

export const MAP_VERSION_INDEXES: IndexDescription[] = [
  // Backs MapVersionConflictError: concurrent saves of the same version collide here.
  { name: 'venueId_version', key: { venueId: 1, version: 1 }, unique: true },
];

/** createIndexes with the same name conflicts Prisma-era databases may carry. */
async function createIndexesIdempotent<T extends Document>(
  collection: Collection<T>,
  indexes: IndexDescription[]
): Promise<void> {
  try {
    await collection.createIndexes(indexes);
    return;
  } catch (error) {
    if (!isIndexConflict(error)) throw error;
  }
  // A conflicting definition exists: reconcile one index at a time, replacing
  // stale definitions instead of failing the whole provisioning step.
  for (const index of indexes) {
    try {
      await collection.createIndexes([index]);
    } catch (error) {
      if (!isIndexConflict(error)) throw error;
      await collection.dropIndex(String(index.name)).catch(() => undefined);
      await collection.createIndexes([index]);
    }
  }
}

/** 85: same name, different spec. 86: same spec already indexed under another name. */
function isIndexConflict(error: unknown): boolean {
  return error instanceof MongoServerError && (error.code === 85 || error.code === 86);
}

/**
 * Ensures every index the service relies on. Idempotent: identical definitions
 * are kept untouched, so it is safe to run on every boot or deploy job.
 */
export async function ensureIndexes(db: Db): Promise<void> {
  await createIndexesIdempotent(db.collection<VenueDocument>(COLLECTIONS.venues), VENUE_INDEXES);
  await createIndexesIdempotent(db.collection<MapVersionDocument>(COLLECTIONS.mapVersions), MAP_VERSION_INDEXES);
}
