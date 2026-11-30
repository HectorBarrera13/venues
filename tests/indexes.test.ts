import { MongoServerError } from 'mongodb';
import { ensureIndexes, MAP_VERSION_INDEXES, VENUE_INDEXES } from '../src/database/indexes';

function fakeDb() {
  const perCollection: Record<string, { createIndexes: jest.Mock; dropIndex: jest.Mock }> = {};
  const collection = (name: string) => {
    if (!perCollection[name]) {
      perCollection[name] = {
        createIndexes: jest.fn().mockResolvedValue([]),
        dropIndex: jest.fn().mockResolvedValue({ ok: 1 }),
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

  it('replaces a stale index definition on conflict (code 85), staying idempotent', async () => {
    const conflict = new MongoServerError({ message: 'index already exists with a different name or spec' });
    Object.assign(conflict, { code: 85 });

    const { db, collection } = fakeDb();
    const venues = collection('venues');
    venues.createIndexes
      .mockRejectedValueOnce(conflict) // batch attempt hits a legacy name collision
      .mockRejectedValueOnce(conflict) // first single retry also conflicts
      .mockResolvedValue([]);

    await ensureIndexes(db);

    expect(venues.dropIndex).toHaveBeenCalledWith('country_city');
    // Batch attempt + one per index + one retry after the drop.
    expect(venues.createIndexes).toHaveBeenCalledTimes(VENUE_INDEXES.length + 2);
  });
});
