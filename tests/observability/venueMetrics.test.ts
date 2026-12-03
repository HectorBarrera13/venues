import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type DataPoint,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import type { Db } from 'mongodb';
import { AUTH_CONFIG } from '../../src/auth/authConfig';
import { reconcileMapPointers } from '../../src/database/reconcile';
import Venue from '../../src/entities/Venue';
import ApiError from '../../src/errors/ApiError';
import { registerVenuesTotalGauge } from '../../src/observability/venueMetrics';
import type { VenueStore } from '../../src/repositories/VenueRepository';
import { VenueSearchService } from '../../src/services/VenueSearchService';
import { VenueService } from '../../src/services/VenueService';
import { MapService } from '../../src/services/map/MapService';
import { MapVersionConflictError, type MapVersionStore } from '../../src/services/map/MapVersionRepository';

function findMetric(resourceMetrics: ResourceMetrics[], name: string) {
  for (const rm of resourceMetrics) {
    for (const sm of rm.scopeMetrics) {
      const found = sm.metrics.find((m) => m.descriptor.name === name);
      if (found) {
        return found;
      }
    }
  }
  return undefined;
}

function getPointValue(points: DataPoint<unknown>[], expectedAttrs: Record<string, string>): number {
  const match = points.find((dp) =>
    Object.entries(expectedAttrs).every(([key, value]) => dp.attributes[key] === value)
  );
  return typeof match?.value === 'number' ? match.value : 0;
}

const VALID_VENUE_PAYLOAD = {
  name: 'Auditorio Nacional',
  address: 'Paseo de la Reforma 50',
  city: 'Mexico City',
  country: 'MX',
  location: { lat: 19.4254, lng: -99.1948 },
};

const VALID_MAP_PAYLOAD = {
  stage: {
    label: 'Main',
    outline: [
      { x: 0.2, y: 0.05 },
      { x: 0.8, y: 0.05 },
      { x: 0.8, y: 0.15 },
      { x: 0.2, y: 0.15 },
    ],
  },
  zones: [
    {
      id: 'zone-a',
      name: 'Floor',
      outline: [
        { x: 0.1, y: 0.2 },
        { x: 0.9, y: 0.2 },
        { x: 0.9, y: 0.9 },
        { x: 0.1, y: 0.9 },
      ],
    },
  ],
  seats: [
    {
      id: 'seat-1',
      label: '1',
      row: 'A',
      zone: 'zone-a',
      position: { x: 0.5, y: 0.5 },
    },
    {
      id: 'seat-2',
      label: '2',
      row: 'A',
      zone: 'zone-a',
      position: { x: 0.6, y: 0.5 },
    },
  ],
};

describe('Venue Domain Metrics (VEN-904)', () => {
  let exporter: InMemoryMetricExporter;
  let reader: PeriodicExportingMetricReader;
  let provider: MeterProvider;

  beforeEach(() => {
    exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    reader = new PeriodicExportingMetricReader({
      exporter,
      exportIntervalMillis: 60_000,
    });
    provider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(provider);
  });

  afterEach(async () => {
    await provider.shutdown();
    metrics.disable();
  });

  it('records venues.registered across created, validation_error, forbidden, and conflict', async () => {
    const existingVenue = new Venue({
      id: 'v-existing',
      ...VALID_VENUE_PAYLOAD,
      ownerId: 'owner-1',
    });

    const repo: VenueStore = {
      save: jest.fn(async (v) => v),
      findPage: jest.fn(),
      search: jest.fn(),
      findById: jest.fn(),
      findByOsmRef: jest.fn(),
      findDuplicate: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(existingVenue),
    };
    const service = new VenueService(repo);
    const owner = { userId: 'owner-1', role: AUTH_CONFIG.roles.VENUE_OWNER, name: 'Owner' };
    const organizer = { userId: 'org-1', role: AUTH_CONFIG.roles.ORGANIZER, name: 'Org' };

    await service.registerVenue(VALID_VENUE_PAYLOAD, owner);
    await expect(service.registerVenue({}, owner)).rejects.toThrow(ApiError);
    await expect(service.registerVenue(VALID_VENUE_PAYLOAD, organizer)).rejects.toThrow(ApiError);
    await expect(service.registerVenue(VALID_VENUE_PAYLOAD, owner)).rejects.toThrow(ApiError);

    await reader.forceFlush();
    const metric = findMetric(exporter.getMetrics(), 'venues.registered');
    expect(metric).toBeDefined();

    const points = (metric?.dataPoints ?? []) as DataPoint<number>[];
    expect(getPointValue(points, { result: 'created' })).toBe(1);
    expect(getPointValue(points, { result: 'validation_error' })).toBe(1);
    expect(getPointValue(points, { result: 'forbidden' })).toBe(1);
    expect(getPointValue(points, { result: 'conflict' })).toBe(1);
  });

  it('caches venues.total countDocuments for at least 60 s across scrapes', async () => {
    let clock = 100_000;
    const countDocuments = jest.fn().mockResolvedValueOnce(42).mockResolvedValueOnce(45);
    const fakeDb = {
      collection: jest.fn().mockReturnValue({ countDocuments }),
    } as unknown as Db;

    const unregister = registerVenuesTotalGauge(fakeDb, 60_000, () => clock);
    try {
      await reader.forceFlush();
      clock += 30_000; // within 60 s TTL -> should NOT re-query MongoDB
      await reader.forceFlush();
      expect(countDocuments).toHaveBeenCalledTimes(1);

      clock += 35_000; // past 60 s TTL -> should refresh
      exporter.reset();
      await reader.forceFlush();
      expect(countDocuments).toHaveBeenCalledTimes(2);

      const metric = findMetric(exporter.getMetrics(), 'venues.total');
      expect(metric).toBeDefined();
      const latestPoint = metric?.dataPoints.at(-1);
      expect(latestPoint?.value).toBe(45);
    } finally {
      unregister();
    }
  });

  it('records map save outcomes, validation error codes, seat count, and save duration', async () => {
    const venue = new Venue({
      id: 'venue-1',
      ...VALID_VENUE_PAYLOAD,
      ownerId: 'owner-1',
    });
    const owner = { userId: 'owner-1', role: AUTH_CONFIG.roles.VENUE_OWNER };

    const mapRepo: MapVersionStore = {
      saveNewVersion: jest
        .fn()
        .mockResolvedValueOnce({ venueId: 'venue-1', version: 1, createdAt: '2026-01-01T00:00:00Z', ...VALID_MAP_PAYLOAD })
        .mockRejectedValue(new MapVersionConflictError('venue-1', 2)),
      findLatest: jest.fn(),
      findByVenueVersion: jest.fn(),
    };
    const mapService = new MapService({ findById: jest.fn().mockResolvedValue(venue) }, mapRepo);

    // 1) saved (2 seats)
    await mapService.saveMap('venue-1', VALID_MAP_PAYLOAD, owner);
    // 2) invalid 400 (malformed payload)
    await expect(mapService.saveMap('venue-1', { zones: 'bad' }, owner)).rejects.toThrow(ApiError);
    // 3) invalid 422 (NO_STAGE + EMPTY_ZONE)
    await expect(
      mapService.saveMap(
        'venue-1',
        {
          stage: null,
          zones: [{ id: 'z1', name: 'Balcony', outline: VALID_MAP_PAYLOAD.zones[0].outline }],
          seats: [],
        },
        owner
      )
    ).rejects.toThrow(ApiError);
    // 4) conflict (retries exhausted)
    await expect(mapService.saveMap('venue-1', VALID_MAP_PAYLOAD, owner)).rejects.toThrow(
      MapVersionConflictError
    );

    await reader.forceFlush();
    const collected = exporter.getMetrics();

    const savedMetric = findMetric(collected, 'venues.map.versions_saved');
    const savedPoints = (savedMetric?.dataPoints ?? []) as DataPoint<number>[];
    expect(getPointValue(savedPoints, { result: 'saved' })).toBe(1);
    expect(getPointValue(savedPoints, { result: 'invalid' })).toBe(2);
    expect(getPointValue(savedPoints, { result: 'conflict' })).toBe(1);

    const errMetric = findMetric(collected, 'venues.map.validation_errors');
    const errPoints = (errMetric?.dataPoints ?? []) as DataPoint<number>[];
    expect(getPointValue(errPoints, { code: 'NO_STAGE' })).toBe(1);
    expect(getPointValue(errPoints, { code: 'EMPTY_ZONE' })).toBe(1);

    const seatsMetric = findMetric(collected, 'venues.map.seats');
    expect(seatsMetric?.dataPoints[0]?.value).toMatchObject({ count: 1, sum: 2 });

    const durationMetric = findMetric(collected, 'venues.map.save.duration');
    expect(durationMetric?.dataPoints.length).toBeGreaterThanOrEqual(3);
  });

  it('records venue search requests and hit histograms across text, geo, and list kinds', async () => {
    const searchService = new VenueSearchService({
      findById: jest.fn(),
      findPage: jest.fn().mockResolvedValue({ items: [], total: 0 }),
      search: jest
        .fn()
        .mockResolvedValueOnce({ items: [], total: 3 })
        .mockResolvedValueOnce({ items: [], total: 0 }),
    });

    await searchService.searchVenues({ city: 'Mexico City' }); // text -> 3 hits
    await searchService.searchVenues({ lat: '19.4', lng: '-99.1', radius_km: '5' }); // geo -> 0 hits
    await searchService.searchVenues({}); // list -> 0 hits

    await reader.forceFlush();
    const collected = exporter.getMetrics();

    const requestsMetric = findMetric(collected, 'venues.search.requests');
    const reqPoints = (requestsMetric?.dataPoints ?? []) as DataPoint<number>[];
    expect(getPointValue(reqPoints, { kind: 'text' })).toBe(1);
    expect(getPointValue(reqPoints, { kind: 'geo' })).toBe(1);
    expect(getPointValue(reqPoints, { kind: 'list' })).toBe(1);

    const resultsMetric = findMetric(collected, 'venues.search.results');
    const textHist = resultsMetric?.dataPoints.find((dp) => dp.attributes.kind === 'text')?.value as {
      count: number;
      sum: number;
    };
    const geoHist = resultsMetric?.dataPoints.find((dp) => dp.attributes.kind === 'geo')?.value as {
      count: number;
      sum: number;
    };
    expect(textHist).toMatchObject({ count: 1, sum: 3 });
    expect(geoHist).toMatchObject({ count: 1, sum: 0 });
  });

  it('records venues.map.reconciled when reconcileMapPointers repairs stale pointers', async () => {
    const fakeDb = {
      collection: jest.fn((name: string) => {
        if (name === 'map_versions') {
          return {
            aggregate: () => ({
              toArray: async () => [
                { _id: 'v-1', highest: 3 },
                { _id: 'v-2', highest: 2 },
              ],
            }),
          };
        }
        return {
          bulkWrite: async () => ({ modifiedCount: 2 }),
        };
      }),
    } as unknown as Db;

    const repaired = await reconcileMapPointers(fakeDb);
    expect(repaired).toBe(2);

    await reader.forceFlush();
    const metric = findMetric(exporter.getMetrics(), 'venues.map.reconciled');
    expect(metric?.dataPoints[0]?.value).toBe(2);
  });
});
