# ADR-001: Native MongoDB driver and boot-time index provisioning

- **Status:** Accepted — **Decision 2 superseded by ADR-002** (single standalone instance)
- **Date:** 2026-11-30
- **Ticket:** VEN-801
- **Context:** Replacement of the follow-up review of the `feature/VEN-801-replace-prisma-with-mongodb-driver` PR

## Context

`venue-service` persisted its data through Prisma on MongoDB. Prisma was removed in favour of the native `mongodb` driver, but the PR left the provisioning contract dangling: the README claimed `npm run db:indexes` "doubles as the deploy-time provisioning job (e.g. a Kubernetes `Job`/`initContainer`)", yet the platform has no such mechanism — nothing in the deployment path ever ran that script. In production nobody created the indexes:

- without the unique `venueId + version` index on `map_versions`, `MapVersionConflictError` could never be triggered by the database and concurrent map saves could silently produce duplicate versions;
- without the `2dsphere` index on `venues.location`, `GET /search?near=...` fails;
- without the partial unique index on `venues.osmRef`, duplicate OpenStreetMap references were accepted.

Only CI (a workflow step) and the compose runbook (a manual command) created indexes, so the guarantee existed everywhere except where the service actually runs.

## Decision

1. **Native driver, code-owned store contract.** The store is described by `src/database/documents.ts` (document shapes; `_id` is the UUID string the API exposes) and `src/database/indexes.ts` (the full 7-index contract: 6 on `venues`, 1 on `map_versions`). There is no ORM schema file to keep in sync.

2. **`rs0` is kept.** *(Superseded by ADR-002: the store now runs as a single standalone `mongod` and the seat-map save no longer uses multi-document transactions — version integrity moved to the unique `venueId + version` index plus a monotonic pointer CAS. This decision, and the `--replSet rs0` in compose/CI it relied on, are historical.)*

3. **Provisioning moves into the service boot.** `src/server.ts` runs `ensureIndexes(db)` between connecting and listening, **fail-fast**: if the connection or index creation fails, the process exits instead of serving traffic without its contract. `ensureIndexes` is idempotent and reconciles conflicting definitions (drop + recreate), which also renames Prisma-era indexes that exist under a different name.

4. **The manual scripts keep their roles, redefined.**
   - `npm run db:indexes` — same boot step, for manual or offline use.
   - `npm run db:check` (`scripts/check-database.ts`) — pings MongoDB and asserts every contract index via `collection.indexes()`, printing `OK / FALTA / DIFIERE` per index (and `EXTRA` for non-contract indexes), exiting non-zero on any difference. It is the natural successor of the schema validation Prisma used to provide, and CI gates on it.
   - `tests/integration/setup/globalSetup.ts` calls `ensureIndexes` directly, mirroring the boot contract instead of spawning `npm run db:indexes`.

## Alternatives considered

- **Keep Prisma** — rejected: the ORM layer was removed deliberately (driver-level control of GeoJSON queries and index provisioning, one less codegen dependency). The mention of "control of transactions" predated ADR-002, which retired transactions altogether for a standalone store.
- **Deploy-time provisioning job (`Job`/`initContainer` running the script)** — rejected: the platform's deploy path has no hook that runs such a job; documenting a mechanism nobody wires up was the original review objection.
- **Lazy/degraded boot** (log a warning and serve anyway) — rejected: every index in the contract is load-bearing for a correctness guarantee (unique conflict detection, geo search, osmRef dedupe). Serving without them trades a loud failure for silent data corruption.

## Consequences

- **Breaking change in the runbook, not in the API.** Operators no longer run `db:indexes` before the service works; the API provisions itself on boot and refuses to start otherwise. Existing deploys need no endpoint changes.
- **Boot now touches the schema-critical path**: startup adds one idempotent `createIndexes` call and fails fast if MongoDB is unreachable or provisioning is rejected. Crash-looping on a broken store is the intended behaviour (readiness probes gate on it).
- **Data pre-flight required before merging.** Because a unique index that cannot be built now blocks the boot, the deployed store was checked first: on the current `venue_db`, all three collections have string `_id`s (0 `ObjectId`s), there are 3 venues / 2 map versions / 3 owners, no duplicate `osmRef` and no duplicate `venueId + version`. Its indexes still carry Prisma-era names (`venues_country_city_idx`, `map_versions_venueId_version_key`, …); the first boot with this code reconciles them to the contract names.
- **No schema migrations.** Collections appear on first write; the index contract is the only enforced invariant, which is exactly what `db:check` now verifies.
