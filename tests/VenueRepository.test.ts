import { VenueRepository } from '../src/repositories/VenueRepository';
import Venue from '../src/entities/Venue';
import { buildVenue } from './helpers/venues';

/** Stored document shape, as the native driver keeps it (_id is the API id). */
const record = {
  _id: 'venue-1',
  name: 'Auditorio Nacional',
  nameNormalized: 'auditorio nacional',
  description: 'Concert hall',
  address: 'Paseo de la Reforma 50',
  city: 'Ciudad de Mexico',
  country: 'MX',
  location: { type: 'Point', coordinates: [-99.1951, 19.4245] },
  externalId: null,
  externalSource: null,
  osmRef: 'way:42',
  latestMapVersion: 3,
  ownerId: 'owner-1',
  createdAt: new Date('2026-10-01T12:00:00.000Z'),
};

/** Chainable FindCursor double for the subset the repository uses. */
function fakeCursor(docs: unknown[]) {
  const cursor: Record<string, jest.Mock> = {
    sort: jest.fn(() => cursor),
    skip: jest.fn(() => cursor),
    limit: jest.fn(() => cursor),
    toArray: jest.fn(async () => docs),
  };
  return cursor;
}

describe('VenueRepository', () => {
  let venues: any;
  let owners: any;
  let repository: VenueRepository;

  beforeEach(() => {
    venues = {
      findOneAndUpdate: jest.fn().mockResolvedValue(record),
      find: jest.fn(() => fakeCursor([record])),
      countDocuments: jest.fn().mockResolvedValue(41),
      findOne: jest.fn().mockResolvedValue(record),
      aggregate: jest.fn(() => ({ toArray: async () => [{ items: [], meta: [] }] })),
    };
    owners = {
      updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
    };
    repository = new VenueRepository({
      collection: (name: string) => (name === 'venues' ? venues : name === 'venue_owners' ? owners : {}),
    } as any);
  });

  it('upserts the owner and stores the location as a GeoJSON Point', async () => {
    const saved = await repository.save(buildVenue({ osmRef: 'way:42' }), 'Alex Morgan');

    expect(owners.updateOne).toHaveBeenCalledWith(
      { _id: 'owner-1' },
      { $set: { name: 'Alex Morgan' } },
      { upsert: true }
    );

    const [filter, update, options] = venues.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: 'venue-1' });
    expect(update.$set).toMatchObject({
      nameNormalized: 'auditorio nacional',
      location: { type: 'Point', coordinates: [-99.1951, 19.4245] },
    });
    // latestMapVersion and createdAt belong to the insert path only.
    expect(update.$set).not.toHaveProperty('latestMapVersion');
    expect(update.$setOnInsert).toMatchObject({
      latestMapVersion: 0,
      ownerId: 'owner-1',
    });
    expect(options).toMatchObject({ upsert: true, returnDocument: 'after' });

    expect(saved).toBeInstanceOf(Venue);
    expect(saved.location).toEqual({ lat: 19.4245, lng: -99.1951 });
    expect(saved.latestMapVersion).toBe(3);
  });

  it('leaves the stored owner name untouched when no name is provided', async () => {
    await repository.save(buildVenue());

    const [, update] = owners.updateOne.mock.calls[0];
    expect(update).toEqual({ $setOnInsert: { name: 'owner-1' } });
  });

  it('reads one page of mapped venues and the total count', async () => {
    const page = await repository.findPage({ skip: 20, take: 20 });

    expect(venues.find).toHaveBeenCalledWith({ latestMapVersion: { $gte: 1 } });
    expect(venues.countDocuments).toHaveBeenCalledWith({ latestMapVersion: { $gte: 1 } });
    expect(venues.find.mock.results[0].value.sort).toHaveBeenCalled();
    expect(page.total).toBe(41);
    expect(page.items[0]).toBeInstanceOf(Venue);
    expect(page.items[0].createdAt).toBe('2026-10-01T12:00:00.000Z');
  });

  it('finds a venue by id', async () => {
    const venue = await repository.findById('venue-1');

    expect(venues.findOne).toHaveBeenCalledWith({ _id: 'venue-1' });
    expect(venue).toBeInstanceOf(Venue);
  });

  it('returns null when no venue has the requested id', async () => {
    venues.findOne.mockResolvedValue(null);
    await expect(repository.findById('missing')).resolves.toBeNull();
  });

  it('finds a venue by osmRef', async () => {
    const venue = await repository.findByOsmRef('way:42');

    expect(venues.findOne).toHaveBeenCalledWith({ osmRef: 'way:42' });
    expect(venue?.osmRef).toBe('way:42');
  });

  it('returns null when no venue has the osmRef', async () => {
    venues.findOne.mockResolvedValue(null);
    await expect(repository.findByOsmRef('node:1')).resolves.toBeNull();
  });

  describe('findDuplicate', () => {
    it('queries by normalized name and matches coordinates rounded to 4 decimals', async () => {
      const venue = await repository.findDuplicate({ nameNormalized: 'auditorio nacional', lat: 19.42452, lng: -99.19508 });

      expect(venues.find).toHaveBeenCalledWith({ nameNormalized: 'auditorio nacional' });
      expect(venue?.id).toBe('venue-1');
    });

    it('does not match the same name at a different position', async () => {
      await expect(repository.findDuplicate({ nameNormalized: 'auditorio nacional', lat: 19.4246, lng: -99.1951 }))
        .resolves.toBeNull();
    });
  });
});
