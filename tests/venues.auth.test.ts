import jwt from 'jsonwebtoken';
import request from 'supertest';
import app from '../src/app';
import { AUTH_CONFIG } from '../src/auth/authConfig';
import Venue from '../src/entities/Venue';
import { venueRepository } from '../src/repositories/VenueRepository';
import { validVenuePayload as validPayload } from './helpers/venues';

const TEST_SECRET = 'integration-test-secret';
process.env.JWT_SECRET = TEST_SECRET;

const { roles, claims } = AUTH_CONFIG;

function token(
  role: string,
  sub: string,
  options: jwt.SignOptions = {}
): string {
  return jwt.sign({ [claims.role]: role }, TEST_SECRET, {
    algorithm: AUTH_CONFIG.algorithm,
    subject: sub,
    expiresIn: '1h',
    ...options,
  });
}

const ownerToken = (sub = 'owner-1') => token(roles.VENUE_OWNER, sub);
const organizerToken = (sub = 'organizer-1') => token(roles.ORGANIZER, sub);
const fanToken = (sub = 'fan-1') => token('FAN', sub);

/** Rewrites the payload of a token while keeping its original signature. */
function tamper(tokenValue: string, mutate: (payload: Record<string, unknown>) => void): string {
  const [header, payload, signature] = tokenValue.split('.');
  const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
  mutate(decoded);
  return [header, Buffer.from(JSON.stringify(decoded)).toString('base64url'), signature].join('.');
}

describe('Venues API authentication and authorization', () => {
  let stored: Venue[];

  beforeEach(() => {
    stored = [];
    jest.spyOn(venueRepository, 'save').mockImplementation(async (venue: Venue) => {
      stored.push(venue);
      return venue;
    });
    jest.spyOn(venueRepository, 'findPage').mockImplementation(async ({ skip, take }) => {
      const mapped = stored.filter((venue) => venue.latestMapVersion >= 1);
      return {
        items: mapped.slice(skip, skip + take),
        total: mapped.length,
      };
    });
    jest.spyOn(venueRepository, 'findByOsmRef').mockImplementation(
      async (osmRef: string) => stored.find((venue) => venue.osmRef === osmRef) ?? null
    );
    jest.spyOn(venueRepository, 'findDuplicate').mockImplementation(async ({ nameNormalized, lat, lng }) =>
      stored.find((venue) => !venue.osmRef && venue.nameNormalized === nameNormalized
        && venue.location.lat === lat && venue.location.lng === lng) ?? null
    );
    jest.spyOn(venueRepository, 'findById').mockImplementation(
      async (id: string) => stored.find((venue) => venue.id === id) ?? null
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('POST /venues', () => {
    it('creates a venue and attributes it to the token subject', async () => {
      const response = await request(app)
        .post('/venues')
        .set('Authorization', `Bearer ${ownerToken('owner-42')}`)
        .send(validPayload)
        .expect(201);

      expect(response.body).toMatchObject({
        name: validPayload.name,
        description: validPayload.description,
        country: 'MX',
        location: validPayload.location,
        latestMapVersion: 0,
        ownerId: 'owner-42',
      });
      expect(typeof response.body.id).toBe('string');
      expect(response.body.id.length).toBeGreaterThan(0);
      expect(stored).toHaveLength(1);
    });

    it.each([
      ['name', { ...validPayload, name: undefined }],
      ['name', { ...validPayload, name: '   ' }],
      ['address', { ...validPayload, address: null }],
      ['city', { ...validPayload, city: '' }],
      ['country', { ...validPayload, country: undefined }],
      ['country', { ...validPayload, country: 'XX' }],
      ['country', { ...validPayload, country: 'MEX' }],
      ['location', { ...validPayload, location: undefined }],
      ['location', { ...validPayload, location: 'Roma Norte' }],
      ['lat', { ...validPayload, location: { lat: 91, lng: 0 } }],
      ['lng', { ...validPayload, location: { lat: 0, lng: '-99.1' } }],
      ['description', { ...validPayload, description: 42 }],
      ['osmRef', { ...validPayload, osmRef: 'node/123' }],
      ['externalSource', { ...validPayload, externalId: '123' }],
    ])('returns 400 naming the invalid field "%s"', async (field, payload) => {
      const response = await request(app)
        .post('/venues')
        .set('Authorization', `Bearer ${ownerToken('owner-42')}`)
        .send(payload)
        .expect(400);

      expect(response.body.error).toBe('Invalid venue data');
      expect(response.body.field).toBe(field);
      expect(response.body.errors).toContainEqual({ field, message: response.body.message });
      expect(stored).toHaveLength(0);
    });

    it('returns 409 with the existing venue id when the osmRef is already registered', async () => {
      const first = await request(app)
        .post('/venues')
        .set('Authorization', `Bearer ${ownerToken('owner-a')}`)
        .send({ ...validPayload, osmRef: 'way:123' })
        .expect(201);

      const response = await request(app)
        .post('/venues')
        .set('Authorization', `Bearer ${ownerToken('owner-b')}`)
        .send({ ...validPayload, name: 'Otro nombre', osmRef: 'way:123' })
        .expect(409);

      expect(response.body.existingVenueId).toBe(first.body.id);
      expect(stored).toHaveLength(1);
    });

    it('without osmRef, rejects the same normalized name at the same position (any owner)', async () => {
      const first = await request(app)
        .post('/venues')
        .set('Authorization', `Bearer ${ownerToken('owner-a')}`)
        .send(validPayload)
        .expect(201);

      const second = await request(app)
        .post('/venues')
        .set('Authorization', `Bearer ${ownerToken('owner-b')}`)
        .send({ ...validPayload, name: `  ${validPayload.name.toUpperCase()} ` })
        .expect(409);

      expect(second.body).toEqual({ error: 'venue already exists', existingVenueId: first.body.id });
      expect(stored).toHaveLength(1);
    });

    it('without osmRef, accepts the same name at a different position', async () => {
      for (const location of [validPayload.location, { lat: 25.6866, lng: -100.3161 }]) {
        await request(app)
          .post('/venues')
          .set('Authorization', `Bearer ${ownerToken('owner-a')}`)
          .send({ ...validPayload, location })
          .expect(201);
      }
      expect(stored).toHaveLength(2);
    });

    it('ignores an ownerId sent in the body and keeps the token subject', async () => {
      const response = await request(app)
        .post('/venues')
        .set('Authorization', `Bearer ${ownerToken('owner-real')}`)
        .send({ ...validPayload, ownerId: 'owner-fake', id: 'venue-fake', unknown: 'ignored' })
        .expect(201);

      expect(response.body.ownerId).toBe('owner-real');
      expect(response.body.id).not.toBe('venue-fake');
      expect(stored).toHaveLength(1);
      expect(stored[0].ownerId).toBe('owner-real');
    });

    it('returns 401 without a token', async () => {
      await request(app).post('/venues').send(validPayload).expect(401);
      expect(stored).toHaveLength(0);
    });

    it('returns 401 when the Authorization header is not a Bearer token', async () => {
      await request(app)
        .post('/venues')
        .set('Authorization', ownerToken('owner-42'))
        .send(validPayload)
        .expect(401);
    });

    it('returns 401 for a tampered token', async () => {
      const forged = tamper(ownerToken('owner-42'), (payload) => {
        payload[claims.role] = roles.VENUE_OWNER;
        payload[claims.subject] = 'owner-hacker';
      });

      await request(app)
        .post('/venues')
        .set('Authorization', `Bearer ${forged}`)
        .send(validPayload)
        .expect(401);
      expect(stored).toHaveLength(0);
    });

    it('returns 401 for a token signed with another secret', async () => {
      const foreign = jwt.sign({ [claims.role]: roles.VENUE_OWNER }, 'another-secret', {
        algorithm: AUTH_CONFIG.algorithm,
        subject: 'owner-42',
        expiresIn: '1h',
      });

      await request(app)
        .post('/venues')
        .set('Authorization', `Bearer ${foreign}`)
        .send(validPayload)
        .expect(401);
    });

    it('returns 401 for an expired token', async () => {
      const expired = token(roles.VENUE_OWNER, 'owner-42', { expiresIn: -60 });

      await request(app)
        .post('/venues')
        .set('Authorization', `Bearer ${expired}`)
        .send(validPayload)
        .expect(401);
      expect(stored).toHaveLength(0);
    });

    it('returns 403 for a valid ORGANIZER token', async () => {
      const response = await request(app)
        .post('/venues')
        .set('Authorization', `Bearer ${organizerToken('organizer-7')}`)
        .send(validPayload)
        .expect(403);

      expect(response.body.error).toContain(roles.ORGANIZER);
      expect(stored).toHaveLength(0);
    });
  });

  describe('GET /venues', () => {
    it('excludes unmapped venues and lists mapped venues publicly and for any authenticated role', async () => {
      const createdA = await request(app)
        .post('/venues')
        .set('Authorization', `Bearer ${ownerToken('owner-a')}`)
        .send({ ...validPayload, name: 'Auditorio A' })
        .expect(201);

      const createdB = await request(app)
        .post('/venues')
        .set('Authorization', `Bearer ${ownerToken('owner-b')}`)
        .send({ ...validPayload, name: 'Auditorio B' })
        .expect(201);

      // Before any map is saved (latestMapVersion === 0), neither appears in C5 listing.
      const beforeMap = await request(app).get('/venues').expect(200);
      expect(beforeMap.body).toEqual({
        data: [],
        pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
      });

      stored = stored.map((venue) =>
        venue.id === createdA.body.id || venue.id === createdB.body.id
          ? new Venue({ ...venue.toJSON(), latestMapVersion: 1 })
          : venue
      );

      const publicResponse = await request(app).get('/venues').expect(200);
      expect(publicResponse.body.pagination.total).toBe(2);
      expect(publicResponse.body.data.map((venue: { ownerId: string }) => venue.ownerId).sort()).toEqual([
        'owner-a',
        'owner-b',
      ]);

      for (const jwtToken of [organizerToken('organizer-9'), fanToken('fan-5')]) {
        const response = await request(app)
          .get('/venues')
          .set('Authorization', `Bearer ${jwtToken}`)
          .expect(200);

        expect(response.body.pagination.total).toBe(2);
        expect(response.body.data.map((venue: { ownerId: string }) => venue.ownerId).sort()).toEqual([
          'owner-a',
          'owner-b',
        ]);
      }
    });

    it('rejects non-owner write attempts (POST /venues and POST /venues/:id/map) with 403', async () => {
      for (const jwtToken of [organizerToken('organizer-7'), fanToken('fan-5')]) {
        await request(app)
          .post('/venues')
          .set('Authorization', `Bearer ${jwtToken}`)
          .send(validPayload)
          .expect(403);

        await request(app)
          .post('/venues/venue-1/map')
          .set('Authorization', `Bearer ${jwtToken}`)
          .send({ stage: null, zones: [], seats: [] })
          .expect(403);
      }
    });

    it('succeeds without a token or even with an expired Authorization header', async () => {
      await request(app).get('/venues').expect(200);

      const expired = token(roles.ORGANIZER, 'organizer-9', { expiresIn: -60 });
      await request(app)
        .get('/venues')
        .set('Authorization', `Bearer ${expired}`)
        .expect(200);
    });
  });

  describe('GET /venues/:id', () => {
    it('returns the venue (even with latestMapVersion 0) publicly and for any authenticated role', async () => {
      const created = await request(app)
        .post('/venues')
        .set('Authorization', `Bearer ${ownerToken('owner-42')}`)
        .send(validPayload)
        .expect(201);

      const publicResponse = await request(app)
        .get(`/venues/${created.body.id}`)
        .expect(200);
      expect(publicResponse.body).toEqual(created.body);
      expect(publicResponse.body.latestMapVersion).toBe(0);

      for (const jwtToken of [organizerToken('organizer-9'), fanToken('fan-5')]) {
        const response = await request(app)
          .get(`/venues/${created.body.id}`)
          .set('Authorization', `Bearer ${jwtToken}`)
          .expect(200);

        expect(response.body).toEqual(created.body);
        expect(response.body.latestMapVersion).toBe(0);
      }
    });

    it('returns 404 for an unknown venue without authentication', async () => {
      const response = await request(app)
        .get('/venues/does-not-exist')
        .expect(404);

      expect(response.body.error).toContain('does-not-exist');
    });
  });
});

export {};