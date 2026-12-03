/**
 * Map use cases for VEN-203 and VEN-204.
 *
 * `saveMap` enforces the documented check order — 404 unknown venue, 403 not the
 * owner, 400 malformed payload, 422 business rules — and only then delegates the
 * `version = (highest saved version) + 1` append to the store. A concurrent save
 * that commits the same version first makes the store throw `MapVersionConflictError`;
 * the retry reads the fresh log again, so parallel saves end up on consecutive
 * versions instead of losing an update.
 */
import type { AuthenticatedUser } from '../../auth/AuthenticatedUser';
import type MapVersion from '../../entities/MapVersion';
import ApiError from '../../errors/ApiError';
import type { MapValidationIssue } from '../../maps/mapFormat';
import {
  recordMapSaveDuration,
  recordMapSeats,
  recordMapValidationErrors,
  recordMapVersionSaved,
} from '../../observability/venueMetrics';
import { venueRepository, type VenueStore } from '../../repositories/VenueRepository';
import { MapVersionConflictError, mapVersionRepository, type MapVersionStore } from './MapVersionRepository';
import { checkMapRules } from './mapRules';
import { parseMapPayload } from './parseMapPayload';

export const MAP_VALIDATION_MESSAGE = 'Map validation failed';

/** Retries allowed when two saves race for the same version number. */
export const SAVE_CONFLICT_RETRIES = 3;

export class MapService {
  constructor(
    private readonly venues: Pick<VenueStore, 'findById'> = venueRepository,
    private readonly maps: MapVersionStore = mapVersionRepository
  ) {}

  async saveMap(venueId: string, body: unknown, user?: AuthenticatedUser): Promise<MapVersion> {
    const venue = await this.venues.findById(venueId);
    if (!venue) throw ApiError.notFound(`Venue "${venueId}" not found`);
    if (!venue.belongsTo(user?.userId)) {
      throw ApiError.forbidden('Only the venue owner can save its seat map');
    }

    const startNs = process.hrtime.bigint();
    const elapsedSeconds = () => Number(process.hrtime.bigint() - startNs) / 1e9;

    let map: ReturnType<typeof parseMapPayload>;
    try {
      map = parseMapPayload(body);
    } catch (error) {
      recordMapVersionSaved('invalid');
      recordMapSaveDuration(elapsedSeconds(), 'invalid');
      throw error;
    }

    const issues: MapValidationIssue[] = checkMapRules(map);
    if (issues.length > 0) {
      recordMapValidationErrors(issues.map((issue) => issue.code));
      recordMapVersionSaved('invalid');
      recordMapSaveDuration(elapsedSeconds(), 'invalid');
      throw ApiError.unprocessable(MAP_VALIDATION_MESSAGE, { errors: issues });
    }

    for (let attempt = 1; ; attempt += 1) {
      try {
        const saved = await this.maps.saveNewVersion(venueId, map);
        recordMapVersionSaved('saved');
        recordMapSaveDuration(elapsedSeconds(), 'saved');
        recordMapSeats(map.seats.length);
        return saved;
      } catch (error) {
        if (!(error instanceof MapVersionConflictError) || attempt > SAVE_CONFLICT_RETRIES) {
          if (error instanceof MapVersionConflictError) {
            recordMapVersionSaved('conflict');
            recordMapSaveDuration(elapsedSeconds(), 'conflict');
          }
          throw error;
        }
      }
    }
  }

  /** Latest version, or the exact `?version=N` asked for. 404 when the venue or the map is missing. */
  async getMap(venueId: string, version?: number): Promise<MapVersion> {
    const venue = await this.venues.findById(venueId);
    if (!venue) throw ApiError.notFound(`Venue "${venueId}" not found`);

    if (version === undefined) {
      // The log is the authority: a snapshot committed before a crash is
      // readable even while latestMapVersion has not caught up (ADR-002).
      const latest = await this.maps.findLatest(venueId);
      if (!latest) throw ApiError.notFound(`Venue "${venueId}" has no map yet`);
      return latest;
    }

    const found = await this.maps.findByVenueVersion(venueId, version);
    if (!found) throw ApiError.notFound(`Venue "${venueId}" has no map version ${version}`);
    return found;
  }
}

export const mapService = new MapService();
