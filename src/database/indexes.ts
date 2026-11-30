import { MongoServerError, type Collection, type Db, type Document, type IndexDescription } from 'mongodb';
import { COLLECTIONS } from './mongo';
import type { MapVersionDocument, VenueDocument } from './documents';

/**
 * Full index contract of the venue store. With the native driver there is no
 * schema to push: collections appear on first write, and the service itself
 * ensures these indexes on boot (`src/server.ts` runs `ensureIndexes` before
 * it starts listening, and fails fast otherwise). `npm run db:indexes` keeps
 * the same contract for manual or diagnostic use, and `npm run db:check`
 * asserts the store against it. These indexes include the ones the previous
 * Prisma schema declared with @@index/@@unique.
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

/**
 * Identity of an index by meaning, ignoring its name: key fields and
 * directions, uniqueness and the partial filter. Two indexes with the same
 * signature are the same index under different names.
 */
export function indexSignature(index: Document): string {
  const key = Object.entries((index.key ?? {}) as Document)
    .map(([field, direction]) => `${field}:${String(direction)}`)
    .sort()
    .join(',');
  const unique = index.unique === true;
  const partial = index.partialFilterExpression ? JSON.stringify(index.partialFilterExpression) : '';
  return `key={${key}} unique=${unique} partial=${partial}`;
}

/**
 * createIndexes fails on databases that carry Prisma-era definitions, in two
 * ways; both are reconciled by inspecting the store and dropping the offender.
 */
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
      // Either the contract name exists with a different spec (86), or the
      // same spec exists under a legacy name (85) — dropping only the
      // contract name would leave a code-85 collision in place and fail the
      // retry, crash-looping the boot on a Prisma-provisioned store.
      const signature = indexSignature(index as unknown as Document);
      for (const existing of await collection.indexes()) {
        if (existing.name === '_id_') continue;
        if (existing.name === index.name || indexSignature(existing) === signature) {
          await collection.dropIndex(String(existing.name)).catch(() => undefined);
        }
      }
      await collection.createIndexes([index]);
    }
  }
}

/** 85: same spec already indexed under another name. 86: same name, different spec. */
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
