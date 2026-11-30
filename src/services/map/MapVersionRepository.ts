/**
 * Persistence for immutable seat-map versions (VEN-203/VEN-205).
 *
 * By design this store exposes only `saveNewVersion` and reads: there is no
 * update or delete path anywhere in the service — versions are immutable and
 * the contract test in tests/map/repository.test.ts asserts that surface.
 * The unique index `venueId_version` (see src/database/indexes.ts) makes
 * concurrent saves of the same version impossible; one of them gets
 * `MapVersionConflictError` and the service retries with the freshly read pointer.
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
   * Inserts version `latestMapVersion + 1` and moves the venue pointer in ONE
   * transaction: if either write fails, nothing is persisted and the pointer
   * stays where it was.
   */
  async saveNewVersion(venueId: string, map: MapPayload): Promise<MapVersion> {
    let attemptedVersion = 0;
    const session = this.client.startSession();
    try {
      let created: MapVersionDocument | undefined;
      await session.withTransaction(async () => {
        const venues = this.db.collection<VenueDocument>(COLLECTIONS.venues);
        const versions = this.db.collection<MapVersionDocument>(COLLECTIONS.mapVersions);

        const venue = await venues.findOne({ _id: venueId }, { session });
        if (!venue) throw ApiError.notFound(`Venue "${venueId}" not found`);
        const version = venue.latestMapVersion + 1;
        attemptedVersion = version;

        const document: MapVersionDocument = {
          _id: randomUUID(),
          venueId,
          version,
          stage: map.stage,
          zones: map.zones,
          seats: map.seats,
          createdAt: new Date(),
        };
        await versions.insertOne(document, { session });
        await venues.updateOne({ _id: venueId }, { $set: { latestMapVersion: version } }, { session });
        created = document;
      });
      if (!created) throw ApiError.notFound(`Venue "${venueId}" not found`);
      return toDomain(created);
    } catch (error) {
      if (isUniqueViolation(error)) {
        // The version number read in this transaction was taken by a concurrent save.
        throw new MapVersionConflictError(venueId, attemptedVersion);
      }
      throw error;
    } finally {
      await session.endSession();
    }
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
