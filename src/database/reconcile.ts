import type { Db } from 'mongodb';
import { recordMapPointersReconciled } from '../observability/venueMetrics';
import { COLLECTIONS } from './mongo';
import type { MapVersionDocument, VenueDocument } from './documents';

/**
 * Adopts map snapshots whose venue pointer never caught up (ADR-002).
 *
 * The seat-map save writes `map_versions` first and moves
 * `venues.latestMapVersion` afterwards with a monotonic CAS — the store is a
 * single standalone MongoDB without multi-document transactions, so a crash
 * between the two writes can leave an adopted-later orphan: a snapshot the log
 * holds but the pointer does not. Deriving the next version from the log means
 * an orphan never wedges the venue; this step simply makes it visible in
 * search again by raising every stale pointer to the highest saved version.
 *
 * Idempotent: the filter re-checks `$lt` per document, so concurrent runs (or
 * a re-run after the fix) write nothing.
 */
export async function reconcileMapPointers(db: Db): Promise<number> {
  // No $update stage: that requires MongoDB 8.2+ and the stack runs 7.0.
  const stale = await db.collection<MapVersionDocument>(COLLECTIONS.mapVersions).aggregate<{
    _id: string;
    highest: number;
  }>([
    { $group: { _id: '$venueId', highest: { $max: '$version' } } },
    { $lookup: { from: COLLECTIONS.venues, localField: '_id', foreignField: '_id', as: 'venue' } },
    { $unwind: '$venue' },
    // $expr, not a bare { $lt: '$highest' }: comparing against a field path
    // inside query operators needs MongoDB 8.0; the stack runs 7.0.
    { $match: { $expr: { $lt: ['$venue.latestMapVersion', '$highest'] } } },
  ]).toArray();

  if (stale.length === 0) return 0;

  const result = await db.collection<VenueDocument>(COLLECTIONS.venues).bulkWrite(
    stale.map((row) => ({
      updateOne: {
        filter: { _id: row._id, latestMapVersion: { $lt: row.highest } },
        update: { $set: { latestMapVersion: row.highest } },
      },
    }))
  );
  recordMapPointersReconciled(result.modifiedCount);
  return result.modifiedCount;
}
