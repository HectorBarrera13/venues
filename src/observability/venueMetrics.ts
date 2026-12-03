import {
  metrics,
  type Counter,
  type Histogram,
  type Meter,
  type ObservableResult,
} from '@opentelemetry/api';
import type { Db } from 'mongodb';
import { COLLECTIONS } from '../database/mongo';
import type { MapErrorCode } from '../maps/mapFormat';

export type VenueRegistrationResult = 'created' | 'validation_error' | 'forbidden' | 'conflict';
export type MapSaveResult = 'saved' | 'invalid' | 'conflict';
export type VenueSearchKind = 'text' | 'geo' | 'list';

interface VenueInstruments {
  registered: Counter;
  mapVersionsSaved: Counter;
  mapValidationErrors: Counter;
  mapSeats: Histogram;
  mapSaveDuration: Histogram;
  searchRequests: Counter;
  searchResults: Histogram;
  mapReconciled: Counter;
}

const instrumentCache = new WeakMap<Meter, VenueInstruments>();

function getVenueInstruments(): VenueInstruments {
  const meter = metrics.getMeter('venue-service');
  const existing = instrumentCache.get(meter);
  if (existing) {
    return existing;
  }

  const created: VenueInstruments = {
    registered: meter.createCounter('venues.registered', {
      description: 'Number of venue registration attempts by outcome',
      unit: '{venue}',
    }),
    mapVersionsSaved: meter.createCounter('venues.map.versions_saved', {
      description: 'Number of seat map save attempts by outcome',
      unit: '{version}',
    }),
    mapValidationErrors: meter.createCounter('venues.map.validation_errors', {
      description: 'Number of seat map business-rule validation errors by code',
      unit: '{error}',
    }),
    mapSeats: meter.createHistogram('venues.map.seats', {
      description: 'Distribution of seat counts across saved seat maps',
      unit: '{seat}',
      advice: {
        explicitBucketBoundaries: [0, 10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000],
      },
    }),
    mapSaveDuration: meter.createHistogram('venues.map.save.duration', {
      description: 'Time spent parsing, validating, and persisting a seat map save',
      unit: 's',
      advice: {
        explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      },
    }),
    searchRequests: meter.createCounter('venues.search.requests', {
      description: 'Number of venue search/list requests by query kind',
      unit: '{request}',
    }),
    searchResults: meter.createHistogram('venues.search.results', {
      description: 'Hit count returned per venue search/list query',
      unit: '{venue}',
      advice: {
        explicitBucketBoundaries: [0, 1, 5, 10, 25, 50, 100],
      },
    }),
    mapReconciled: meter.createCounter('venues.map.reconciled', {
      description: 'Number of stale venue map pointers repaired during boot reconciliation',
      unit: '{pointer}',
    }),
  };

  instrumentCache.set(meter, created);
  return created;
}

export function recordVenueRegistered(result: VenueRegistrationResult): void {
  getVenueInstruments().registered.add(1, { result });
}

export function recordMapVersionSaved(result: MapSaveResult): void {
  getVenueInstruments().mapVersionsSaved.add(1, { result });
}

export function recordMapValidationErrors(codes: readonly MapErrorCode[]): void {
  const { mapValidationErrors } = getVenueInstruments();
  for (const code of codes) {
    mapValidationErrors.add(1, { code });
  }
}

export function recordMapSeats(seatCount: number): void {
  getVenueInstruments().mapSeats.record(seatCount);
}

export function recordMapSaveDuration(durationSeconds: number, result: MapSaveResult): void {
  getVenueInstruments().mapSaveDuration.record(durationSeconds, { result });
}

export function recordVenueSearch(kind: VenueSearchKind, hitCount: number): void {
  const { searchRequests, searchResults } = getVenueInstruments();
  searchRequests.add(1, { kind });
  searchResults.record(hitCount, { kind });
}

export function recordMapPointersReconciled(count: number): void {
  if (count > 0) {
    getVenueInstruments().mapReconciled.add(count);
  }
}

/**
 * Registers the `venues.total` observable gauge backed by `countDocuments` on
 * the `venues` collection, cached for at least `ttlMs` (default 60 s) so
 * metric collections never trigger a database query on every scrape.
 */
export function registerVenuesTotalGauge(
  db: Pick<Db, 'collection'>,
  ttlMs = 60_000,
  now: () => number = () => Date.now()
): () => void {
  const effectiveTtlMs = Math.max(60_000, ttlMs);
  const meter = metrics.getMeter('venue-service');
  const gauge = meter.createObservableGauge('venues.total', {
    description: 'Total number of registered venues in the store (cached)',
    unit: '{venue}',
  });

  let cachedValue: number | undefined;
  let lastRefreshedAt = -Infinity;

  const callback = async (result: ObservableResult): Promise<void> => {
    const timestamp = now();
    if (cachedValue === undefined || timestamp - lastRefreshedAt >= effectiveTtlMs) {
      try {
        cachedValue = await db.collection(COLLECTIONS.venues).countDocuments();
        lastRefreshedAt = timestamp;
      } catch {
        // Keep last observed value when the store is temporarily unreachable.
      }
    }

    if (cachedValue !== undefined) {
      result.observe(cachedValue);
    }
  };

  gauge.addCallback(callback);
  return () => {
    gauge.removeCallback(callback);
  };
}
