import { MongoServerError, type Document } from 'mongodb';
import { ensureIndexes, MAP_VERSION_INDEXES, VENUE_INDEXES } from '../src/database/indexes';

function conflictWith(code: 85 | 86, message: string): MongoServerError {
  const error = new MongoServerError({ message });
  Object.assign(error, { code });
  return error;
}

function fakeDb(existing: Record<string, Document[]> = {}) {
  const perCollection: Record<
    string,
    { createIndexes: jest.Mock; dropIndex: jest.Mock; indexes: jest.Mock }
  > = {};
  const collection = (name: string) => {
    if (!perCollection[name]) {
      perCollection[name] = {
        createIndexes: jest.fn().mockResolvedValue([]),
        dropIndex: jest.fn().mockResolvedValue({ ok: 1 }),
        indexes: jest.fn().mockResolvedValue(existing[name] ?? [{ name: '_id_', key: { _id: 1 } }]),
      };
    }
    return perCollection[name];
  };
  return { db: { collection } as any, collection };
}

describe('ensureIndexes', () => {
  it('creates every declared index on venues and map_versions', async () => {
    const { db, collection } = fakeDb();

    await ensureIndexes(db);

    expect(collection('venues').createIndexes).toHaveBeenCalledWith(VENUE_INDEXES);
    expect(collection('map_versions').createIndexes).toHaveBeenCalledWith(MAP_VERSION_INDEXES);
  });

  it('declares the geo search and dedupe indexes on venues', async () => {
    const { db, collection } = fakeDb();

    await ensureIndexes(db);

    const indexes = collection('venues').createIndexes.mock.calls[0][0];
    expect(indexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'venues_location_2dsphere', key: { location: '2dsphere' } }),
        expect.objectContaining({
          name: 'venues_osmRef_unique_partial',
          key: { osmRef: 1 },
          unique: true,
          partialFilterExpression: { osmRef: { $type: 'string' } },
        }),
        expect.objectContaining({ name: 'country_city', key: { country: 1, city: 1 } }),
        expect.objectContaining({ name: 'nameNormalized', key: { nameNormalized: 1 } }),
        expect.objectContaining({ name: 'ownerId', key: { ownerId: 1 } }),
        expect.objectContaining({ name: 'latestMapVersion', key: { latestMapVersion: 1 } }),
      ])
    );
  });

  it('keeps the unique venueId+version index that backs conflict detection', () => {
    expect(MAP_VERSION_INDEXES).toEqual([
      { name: 'venueId_version', key: { venueId: 1, version: 1 }, unique: true },
    ]);
  });

  it('drops the legacy index that holds the same spec under another name (code 85)', async () => {
    // What a `prisma db push` store looks like: `venues_country_city_idx`
    // carries the contract spec, so creating `country_city` is rejected.
    // Dropping the contract name instead of the legacy one (as an earlier
    // version did) makes the retry fail again and crash-loops the boot.
    const conflict = conflictWith(85, 'Index already exists with a different name: venues_country_city_idx');
    const { db, collection } = fakeDb({
      venues: [
        { name: '_id_', key: { _id: 1 } },
        { name: 'venues_country_city_idx', key: { country: 1, city: 1 } },
      ],
    });
    const venues = collection('venues');
    venues.createIndexes
      .mockRejectedValueOnce(conflict) // batch attempt collides with the legacy store
      .mockRejectedValueOnce(conflict) // first single retry for country_city
      .mockResolvedValue([]); // every later create succeeds

    await ensureIndexes(db);

    expect(venues.dropIndex).toHaveBeenCalledWith('venues_country_city_idx');
    expect(venues.dropIndex).not.toHaveBeenCalledWith('country_city');
    // Batch attempt + one per index + one retry after the drop.
    expect(venues.createIndexes).toHaveBeenCalledTimes(VENUE_INDEXES.length + 2);
  });

  it('replaces the contract index when its name exists with a stale spec (code 86)', async () => {
    const conflict = conflictWith(86, 'An index with name country_city has already been created with different options.');
    const { db, collection } = fakeDb({
      venues: [
        { name: '_id_', key: { _id: 1 } },
        { name: 'country_city', key: { city: 1, country: 1 }, unique: true },
      ],
    });
    const venues = collection('venues');
    venues.createIndexes
      .mockRejectedValueOnce(conflict) // batch attempt
      .mockRejectedValueOnce(conflict) // first single retry for country_city
      .mockResolvedValue([]);

    await ensureIndexes(db);

    expect(venues.dropIndex).toHaveBeenCalledWith('country_city');
  });
});
