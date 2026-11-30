/**
 * VEN-701 — the venue store runs as a replica set, so driver transactions
 * really commit and really roll back. Also covers the VEN-203 acceptance
 * criteria that can only be proven on a live replica set.
 */
import fs from 'node:fs';
import path from 'node:path';
import { checkTransactions } from '../../src/database/transactionCheck';
import { COLLECTIONS } from '../../src/database/mongo';
import type { MapVersionDocument, VenueDocument, VenueOwnerDocument } from '../../src/database/documents';
import { parseMapPayload } from '../../src/services/map/parseMapPayload';
import { MapVersionConflictError, mapVersionRepository } from '../../src/services/map/MapVersionRepository';
import { getClient, getDb, disconnectDatabase, resetDatabase } from './setup/database';

const validMap = parseMapPayload(
  JSON.parse(fs.readFileSync(path.resolve(__dirname, '../fixtures/maps/valid-v1.json'), 'utf8')),
);

async function seedVenue(id = 'tx-venue'): Promise<string> {
  const db = getDb();
  await db.collection<VenueOwnerDocument>(COLLECTIONS.venueOwners).insertOne({ _id: 'tx-owner', name: 'Owner' });
  await db.collection<VenueDocument>(COLLECTIONS.venues).insertOne({
    _id: id,
    name: 'Transaction Hall',
    nameNormalized: 'transaction hall',
    description: null,
    address: 'Calle 60',
    city: 'Merida',
    country: 'MX',
    location: { type: 'Point', coordinates: [-89.62, 20.97] },
    externalId: null,
    externalSource: null,
    osmRef: null,
    latestMapVersion: 0,
    ownerId: 'tx-owner',
    createdAt: new Date(),
  });
  return id;
}

beforeEach(resetDatabase);
afterAll(async () => {
  await resetDatabase();
  await disconnectDatabase();
});

describe('MongoDB replica set (VEN-701)', () => {
  it('reports a replica set and honours commit and rollback', async () => {
    const result = await checkTransactions(getClient());
    expect(result.replicaSet).toEqual(expect.any(String));
    expect(result.committed).toBe(true);
    expect(result.rolledBack).toBe(true);
  });

  it('leaves no probe documents behind', async () => {
    await checkTransactions(getClient());
    await expect(getDb().collection(COLLECTIONS.venueOwners).countDocuments({})).resolves.toBe(0);
  });
});

describe('transactional seat-map save on the replica set (VEN-203)', () => {
  it('stores v1 then v2 and moves the pointer each time', async () => {
    const venueId = await seedVenue();
    await expect(mapVersionRepository.saveNewVersion(venueId, validMap)).resolves.toMatchObject({ version: 1 });
    await expect(mapVersionRepository.saveNewVersion(venueId, validMap)).resolves.toMatchObject({ version: 2 });
    const venue = await getDb().collection<VenueDocument>(COLLECTIONS.venues).findOne({ _id: venueId });
    expect(venue?.latestMapVersion).toBe(2);
  });

  it('rolls back on a unique-index collision: the pointer does not move and no orphan version is left', async () => {
    const venueId = await seedVenue();
    // A version 1 the pointer does not know about: the next save collides on the
    // unique venueId+version index.
    await getDb().collection<MapVersionDocument>(COLLECTIONS.mapVersions).insertOne({
      _id: 'orphan-v1',
      venueId,
      version: 1,
      stage: {},
      zones: [],
      seats: [],
      createdAt: new Date(),
    });

    await expect(mapVersionRepository.saveNewVersion(venueId, validMap)).rejects.toBeInstanceOf(MapVersionConflictError);

    const venue = await getDb().collection<VenueDocument>(COLLECTIONS.venues).findOne({ _id: venueId });
    expect(venue?.latestMapVersion).toBe(0);
    await expect(
      getDb().collection(COLLECTIONS.mapVersions).countDocuments({ venueId })
    ).resolves.toBe(1);
  });
});
