/**
 * Persistence for immutable seat-map versions (VEN-203/VEN-205).
 *
 * By design this store exposes only `saveNewVersion` and reads: there is no
 * update or delete path anywhere in the service — versions are immutable and
 * the contract test in tests/map/service.test.ts asserts that surface.
 * The unique index `venueId_version` (see src/database/indexes.ts) makes
 * concurrent saves of the same version impossible; one of them gets
 * `MapVersionConflictError` and the service retries with the freshly read log.
 *
 * The store is a single standalone MongoDB (ADR-002): there are no
 * multi-document transactions. Atomicity comes from two invariants instead:
 * the version number is derived from the log (highest `map_versions` entry +
 * 1), never from the venue pointer, and the pointer is moved with a monotonic
 * compare-and-swap — so it never goes backwards and a snapshot committed
 * before a crash is adopted by `reconcileMapPointers` on the next boot.
 */
import { randomUUID } from 'node:crypto';
import { MongoServerError, type Db, type MongoClient } from 'mongodb';
import { COLLECTIONS, getClient } from '../../database/mongo';
import type { MapVersionDocument, VenueDocument } from '../../database/documents';
import MapVersion from '../../entities/MapVersion';
import ApiError from '../../errors/ApiError';
import type { MapPayload } from '../../maps/mapFormat';

/** Thrown when another save committed the same `venueId + version` first. */
export class MapVersionConflictError extends Error {
  constructor(venueId: string, version: number) {
    super(`Map version ${version} of venue "${venueId}" was saved concurrently`);
    this.name = 'MapVersionConflictError';
  }
}

/** MongoDB reports a unique index violation (E11000) on the failing write. */
function isUniqueViolation(error: unknown): boolean {
  return error instanceof MongoServerError && error.code === 11000;
}

function toDomain(record: MapVersionDocument): MapVersion {
  return new MapVersion({
    venueId: record.venueId,
    version: record.version,
    createdAt: record.createdAt,
    stage: record.stage as MapPayload['stage'],
    zones: record.zones as MapPayload['zones'],
    seats: record.seats as MapPayload['seats'],
  });
}

export interface MapVersionStore {
  saveNewVersion(venueId: string, map: MapPayload): Promise<MapVersion>;
  findByVenueVersion(venueId: string, version: number): Promise<MapVersion | null>;
  findLatest(venueId: string): Promise<MapVersion | null>;
}

export class MapVersionRepository implements MapVersionStore {
  private injected?: MongoClient;

  constructor(client?: MongoClient) {
    this.injected = client;
  }

  private get client(): MongoClient {
    return this.injected ?? getClient();
  }

  private get db(): Db {
    return this.client.db();
  }

  /**
   * Appends version `max(log) + 1` and then moves the venue pointer with a
   * monotonic CAS. There is no transaction (ADR-002): the unique
   * `venueId_version` index serializes concurrent saves, and a crash between
   * the two writes leaves at most a snapshot the pointer has not adopted yet —
   * `reconcileMapPointers` aligns it on the next boot, and reads use the log.
   */
  async saveNewVersion(venueId: string, map: MapPayload): Promise<MapVersion> {
    const venues = this.db.collection<VenueDocument>(COLLECTIONS.venues);
    const versions = this.db.collection<MapVersionDocument>(COLLECTIONS.mapVersions);

    const venue = await venues.findOne({ _id: venueId });
    if (!venue) throw ApiError.notFound(`Venue "${venueId}" not found`);

    // The log is the source of truth; latestMapVersion is a projection of it.
    const top = await versions.findOne({ venueId }, { sort: { version: -1 }, projection: { version: 1 } });
    const version = (top?.version ?? 0) + 1;

    const document: MapVersionDocument = {
      _id: randomUUID(),
      venueId,
      version,
      stage: map.stage,
      zones: map.zones,
      seats: map.seats,
      createdAt: new Date(),
    };
    try {
      // The unique (venueId, version) index resolves concurrent saves:
      // the loser gets E11000 and the service retries against the fresh log.
      await versions.insertOne(document);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new MapVersionConflictError(venueId, version);
      }
      throw error;
    }
    // Monotonic CAS: the pointer never moves backwards, even racing a retry.
    await venues.updateOne({ _id: venueId, latestMapVersion: { $lt: version } }, { $set: { latestMapVersion: version } });
    return toDomain(document);
  }

  async findByVenueVersion(venueId: string, version: number): Promise<MapVersion | null> {
    const record = await this.db
      .collection<MapVersionDocument>(COLLECTIONS.mapVersions)
      .findOne({ venueId, version });
    return record ? toDomain(record) : null;
  }

  async findLatest(venueId: string): Promise<MapVersion | null> {
    const record = await this.db
      .collection<MapVersionDocument>(COLLECTIONS.mapVersions)
      .findOne({ venueId }, { sort: { version: -1 } });
    return record ? toDomain(record) : null;
  }
}

export const mapVersionRepository = new MapVersionRepository();
