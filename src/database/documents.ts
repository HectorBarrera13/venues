import type { Document } from 'mongodb';
import type { GeoPoint } from '../entities/Venue';

/**
 * Stored shapes of the venue service collections, as written by the native
 * MongoDB driver. `_id` is the UUID string the API exposes (never an ObjectId),
 * matching the documents the previous `prisma db push` schema produced.
 */
export interface VenueDocument extends Document {
  _id: string;
  name: string;
  /** Lower-case, accent-free, whitespace-collapsed copy of `name` for search and dedupe. */
  nameNormalized: string;
  description: string | null;
  address: string;
  city: string;
  /** ISO 3166-1 alpha-2, upper case. */
  country: string;
  location: GeoPoint;
  /** Identifier of the venue in `externalSource` (e.g. a Nominatim place_id). */
  externalId: string | null;
  /** Geocoder the venue was resolved with, e.g. "nominatim". */
  externalSource: string | null;
  /** OpenStreetMap reference "<node|way|relation>:<id>", unique when present. */
  osmRef: string | null;
  /**
   * Cache of the highest snapshot in `map_versions`; the log is the source of
   * truth (ADR-002). After a crash it may lag one version behind until
   * `reconcileMapPointers` aligns it on the next boot, and it never goes backwards.
   */
  latestMapVersion: number;
  ownerId: string;
  createdAt: Date;
}

export interface VenueOwnerDocument extends Document {
  _id: string;
  name: string;
}

/**
 * Immutable snapshot of a venue seat map. A new version is inserted on every
 * save; existing versions are never updated. Payload format: docs/map-format.md.
 */
export interface MapVersionDocument extends Document {
  _id: string;
  venueId: string;
  version: number;
  stage: unknown;
  zones: unknown;
  seats: unknown;
  createdAt: Date;
}
