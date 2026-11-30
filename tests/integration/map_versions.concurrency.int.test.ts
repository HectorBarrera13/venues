/**
 * VEN-203 (redefined by ADR-002) — seat-map version integrity on a single
 * standalone MongoDB, with NO multi-document transactions. What replaces them:
 *
 * 1. the unique `(venueId, version)` index serializes concurrent saves;
 * 2. the version number is derived from the log (highest + 1), never from the
 *    venue pointer, so an orphan snapshot never wedges a venue;
 * 3. the pointer moves with a monotonic CAS — it never goes backwards — and
 *    `reconcileMapPointers` adopts whatever the crash left behind on boot;
 * 4. reads (`GET /map`) use the log, so an adopted-later snapshot is already
 *    readable before any reconcile runs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MongoServerError } from 'mongodb';
import { COLLECTIONS } from '../../src/database/mongo';
import type { MapVersionDocument, VenueDocument, VenueOwnerDocument } from '../../src/database/documents';
import { reconcileMapPointers } from '../../src/database/reconcile';
import { mapService } from '../../src/services/map/MapService';
import { MapVersionConflictError, mapVersionRepository } from '../../src/services/map/MapVersionRepository';
import { venueRepository } from '../../src/repositories/VenueRepository';
import { parseMapPayload } from '../../src/services/map/parseMapPayload';
import type { MapPayload } from '../../src/maps/mapFormat';
import { getDb, disconnectDatabase, resetDatabase } from './setup/database';

const validMap: MapPayload = parseMapPayload(
  JSON.parse(fs.readFileSync(path.resolve(__dirname, '../fixtures/maps/valid-v1.json'), 'utf8')),
);
const rawBody = () => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../fixtures/maps/valid-v1.json'), 'utf8'));

const OWNER = 'single-owner';

async function seedVenue(id = 'single-venue', latestMapVersion = 0): Promise<string> {
  const db = getDb();
  await db.collection<VenueOwnerDocument>(COLLECTIONS.venueOwners).insertOne({ _id: OWNER, name: 'Owner' });
  await db.collection<VenueDocument>(COLLECTIONS.venues).insertOne({
    _id: id,
    name: 'Standalone Hall',
    nameNormalized: 'standalone hall',
    description: null,
    address: 'Calle 60',
    city: 'Merida',
    country: 'MX',
    location: { type: 'Point', coordinates: [-89.62, 20.97] },
    externalId: null,
    externalSource: null,
    osmRef: null,
    latestMapVersion,
    ownerId: OWNER,
    createdAt: new Date(),
  });
  return id;
}

const pointerOf = async (venueId: string): Promise<number> => {
  const venue = await getDb().collection<VenueDocument>(COLLECTIONS.venues).findOne({ _id: venueId });
  return venue?.latestMapVersion ?? -1;
};

const versionsOf = async (venueId: string): Promise<number[]> =>
  (await getDb().collection<MapVersionDocument>(COLLECTIONS.mapVersions).find({ venueId }).toArray())
    .map((row) => row.version)
    .sort((a, b) => a - b);

beforeEach(resetDatabase);
afterAll(async () => {
  await resetDatabase();
  await disconnectDatabase();
});

describe('sequential and concurrent seat-map saves (VEN-203)', () => {
  it('stores v1 then v2 and moves the pointer each time', async () => {
    const venueId = await seedVenue();
    await expect(mapVersionRepository.saveNewVersion(venueId, validMap)).resolves.toMatchObject({ version: 1 });
    await expect(mapVersionRepository.saveNewVersion(venueId, validMap)).resolves.toMatchObject({ version: 2 });
    expect(await pointerOf(venueId)).toBe(2);
  });

  it('two concurrent saves end on consecutive versions with zero duplicates', async () => {
    const venueId = await seedVenue();
    const results = await Promise.allSettled([
      mapService.saveMap(venueId, rawBody(), { userId: OWNER }),
      mapService.saveMap(venueId, rawBody(), { userId: OWNER }),
    ]);
    results.forEach((result) => expect(result.status).toBe('fulfilled'));
    const versions = results.map((result) => (result as PromiseFulfilledResult<{ version: number }>).value.version);
    expect(versions.slice().sort((a, b) => a - b)).toEqual([1, 2]);
    // No (venueId, version) was written twice, and the pointer sits on the top.
    expect(await versionsOf(venueId)).toEqual([1, 2]);
    expect(await pointerOf(venueId)).toBe(2);
  });
});

describe('crash between the snapshot insert and the pointer CAS', () => {
  it('the snapshot is orphaned: invisible in search, but already readable via the log', async () => {
    const venueId = await seedVenue();
    // Persisted state exactly as a crash between insertOne and the CAS leaves it.
    await getDb().collection<MapVersionDocument>(COLLECTIONS.mapVersions).insertOne({
      _id: 'orphan-v1',
      venueId,
      version: 1,
      stage: {},
      zones: [],
      seats: [],
      createdAt: new Date(),
    });

    // Search still hides the venue (it filters latestMapVersion >= 1).
    const before = await venueRepository.search({ skip: 0, take: 10, filters: { city: 'Merida' } });
    expect(before.items.map((hit) => hit.venue.id)).not.toContain(venueId);

    // But the read path uses the log (ADR-002): no 404, no restart needed.
    await expect(mapService.getMap(venueId)).resolves.toMatchObject({ version: 1 });

    // And the next save derives from the log, adopting the orphan instead of
    // wedging on an E11000 collision like the old pointer-based rule would.
    await expect(mapVersionRepository.saveNewVersion(venueId, validMap)).resolves.toMatchObject({ version: 2 });
  });

  it('reconcileMapPointers adopts the orphan and makes the venue visible again', async () => {
    const venueId = await seedVenue();
    await getDb().collection<MapVersionDocument>(COLLECTIONS.mapVersions).insertOne({
      _id: 'orphan-v1',
      venueId,
      version: 1,
      stage: {},
      zones: [],
      seats: [],
      createdAt: new Date(),
    });

    await expect(reconcileMapPointers(getDb())).resolves.toBe(1);
    expect(await pointerOf(venueId)).toBe(1);

    const after = await venueRepository.search({ skip: 0, take: 10, filters: { city: 'Merida' } });
    expect(after.items.map((hit) => hit.venue.id)).toContain(venueId);

    // Idempotent: a second boot reconciles nothing.
    await expect(reconcileMapPointers(getDb())).resolves.toBe(0);
  });
});

describe('pointer invariants', () => {
  it('the CAS never moves the pointer backwards', async () => {
    // A pointer ahead of the log (already reconciled, or simply ahead): the
    // save appends version 1 but must NOT lower the pointer.
    const venueId = await seedVenue('ahead-venue', 5);
    await expect(mapVersionRepository.saveNewVersion(venueId, validMap)).resolves.toMatchObject({ version: 1 });
    expect(await pointerOf(venueId)).toBe(5);
  });

  it('the unique index rejects a manual duplicate of (venueId, version)', async () => {
    const venueId = await seedVenue();
    await mapVersionRepository.saveNewVersion(venueId, validMap);
    await expect(
      getDb().collection<MapVersionDocument>(COLLECTIONS.mapVersions).insertOne({
        _id: 'dup-v1',
        venueId,
        version: 1,
        stage: {},
        zones: [],
        seats: [],
        createdAt: new Date(),
      })
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('maps E11000 on the version insert to MapVersionConflictError', async () => {
    const venueId = await seedVenue();
    await mapVersionRepository.saveNewVersion(venueId, validMap);

    // Force the exact race the unique index resolves: both writers computed
    // the same next version and the loser receives the duplicate-key error.
    interface InsertTarget {
      insertOne(doc: unknown, options?: unknown): Promise<unknown>;
    }
    const collection = getDb().collection<MapVersionDocument>(COLLECTIONS.mapVersions);
    const prototype = Object.getPrototypeOf(collection) as InsertTarget;
    const spy = jest.spyOn(prototype, 'insertOne').mockRejectedValueOnce(
      Object.assign(new MongoServerError({ message: 'duplicate key (forced)' }), { code: 11000 })
    );
    try {
      await expect(mapVersionRepository.saveNewVersion(venueId, validMap)).rejects.toBeInstanceOf(
        MapVersionConflictError
      );
    } finally {
      spy.mockRestore();
    }
  });
});
