import { MongoServerError } from 'mongodb';
import type { AuthenticatedUser } from '../auth/AuthenticatedUser';
import { AUTH_CONFIG, normalizeRole } from '../auth/authConfig';
import Venue, { VenueValidationError } from '../entities/Venue';
import ApiError from '../errors/ApiError';
import { recordVenueRegistered } from '../observability/venueMetrics';
import { venueRepository, type VenueStore } from '../repositories/VenueRepository';
import { parseCreateVenue } from '../validation/venueInput';
import { VenueSearchService, type Paginated, type Pagination } from './VenueSearchService';

export type VenueUser = AuthenticatedUser;
export type { Paginated, Pagination };

/** MongoDB reports a unique index violation (including partial indexes) as E11000. */
function isUniqueViolation(error: unknown): boolean {
  return error instanceof MongoServerError && error.code === 11000;
}

export const DUPLICATE_VENUE_MESSAGE = 'venue already exists';

/** Dedupe is global: one physical venue, one registration, whoever the owner is. */
function duplicateVenue(existing: Venue): ApiError {
  return ApiError.conflict(DUPLICATE_VENUE_MESSAGE, { existingVenueId: existing.id });
}

export class VenueService {
  private readonly searchService: VenueSearchService;

  constructor(private readonly repository: VenueStore = venueRepository) {
    this.searchService = new VenueSearchService(repository);
  }

  async listVenues(rawQuery?: unknown): Promise<Paginated<Venue>> {
    const { data, pagination } = await this.searchService.searchVenues(rawQuery);
    return {
      data: data.map((hit) => hit.venue),
      pagination,
    };
  }

  async getVenueById(id: string): Promise<Venue> {
    return this.searchService.getVenueById(id);
  }

  async venueExists(id: string): Promise<boolean> {
    return Boolean(await this.repository.findById(id));
  }

  async registerVenue(body: unknown, currentUser?: VenueUser): Promise<Venue> {
    let command: ReturnType<typeof parseCreateVenue>;
    let venue: Venue;
    try {
      command = parseCreateVenue(body);
      if (!currentUser?.userId || normalizeRole(currentUser.role) !== AUTH_CONFIG.roles.VENUE_OWNER) {
        recordVenueRegistered('forbidden');
        throw ApiError.forbidden();
      }

      venue = new Venue({ ...command, ownerId: currentUser.userId });
    } catch (error) {
      if (error instanceof VenueValidationError || (error instanceof ApiError && error.status === 400)) {
        recordVenueRegistered('validation_error');
      }
      throw error;
    }

    // With an osmRef, it alone identifies the place; without it, fall back to name + rounded coordinates.
    // Only the osmRef path is race-safe (unique index); the fallback is a best-effort check.
    const existing = command.osmRef
      ? await this.repository.findByOsmRef(command.osmRef)
      : await this.repository.findDuplicate({ nameNormalized: venue.nameNormalized, ...venue.location });
    if (existing) {
      recordVenueRegistered('conflict');
      throw duplicateVenue(existing);
    }

    try {
      const saved = await this.repository.save(venue, currentUser.name);
      recordVenueRegistered('created');
      return saved;
    } catch (error) {
      // Another request registered the same osmRef between the check and the insert.
      const winner = command.osmRef && isUniqueViolation(error)
        ? await this.repository.findByOsmRef(command.osmRef)
        : null;
      if (winner) {
        recordVenueRegistered('conflict');
        throw duplicateVenue(winner);
      }
      throw error;
    }
  }
}

export const venueService = new VenueService();
