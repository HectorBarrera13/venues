# ADR-002: Single standalone MongoDB instance (no replica set, no transactions)

- **Status:** Accepted
- **Date:** 2026-11-30
- **Ticket:** VEN-701 (redefined)
- **Supersedes:** ADR-001, Decision 2 (`rs0` is kept)

## Context

`venue-service` ran MongoDB as a single-node replica set (`--replSet rs0`) for one
reason: the seat-map save wrote two documents (the new `map_versions` snapshot and
the bumped `venues.latestMapVersion` pointer) inside a multi-document transaction,
and transactions require a replica set. That forced every environment to carry
replica-set machinery: the `rs.initiate()` healthcheck in `compose.yaml`, an init
container in the shrine deploy (`venue-db-init`), an `rs.initiate` step in CI, a
`checkTransactions` gate, and a `MongoMemoryReplSet` in the integration suite.

The platform decision (confirmed with the professor) is that the venue store is
**one standalone `mongod`**: no replicas, no high-availability requirement, one
container in every environment. That removes the only reason the replica set
existed, so the transactions have to go with it.

## Decision

Run MongoDB as a **single standalone instance** and replace the multi-document
transaction with store-level invariants:

1. **The version log is the source of truth.** `saveNewVersion` derives the next
   version from `map_versions` itself (`highest saved version + 1`), never from
   `venues.latestMapVersion`. The venue pointer is a projection of the log.
2. **Uniqueness is enforced by the database.** The unique `venueId_version` index
   serializes concurrent saves: the loser of a race gets `E11000`, mapped to
   `MapVersionConflictError`, and `MapService` retries (budget: 3).
3. **The pointer moves with a monotonic CAS**
   (`{ latestMapVersion: { $lt: version } }`): it never goes backwards.
4. **Crash leftovers are adopted at boot.** `reconcileMapPointers`
   (`src/database/reconcile.ts`) raises every pointer that sits below the highest
   snapshot in the log. It runs in the boot chain
   (`connect → ensureIndexes → reconcile → listen`), idempotent and fail-fast.
5. **Reads consult the log.** `GET /venues/{id}/map` serves `findLatest` from
   `map_versions`, not the pointer, so a snapshot committed before a crash is
   readable immediately. The pointer only feeds the search filter
   (`latestMapVersion >= 1`).

Consequently the `rs0` machinery is deleted everywhere: compose command,
init healthcheck (replaced by a plain `ping` healthcheck so `depends_on` still
orders boot), CI step, `db:verify-tx`, `transactionCheck`, `MongoMemoryReplSet`.
The shrine resource (`venue-db.yml`) becomes a stock `mongo:7.0` with no command
override, and `venue-db-init.yml` is deleted.

`VEN-701` is **redefined** from "the store runs as a replica set" to "map-version
integrity is guaranteed without transactions (unique index + log-derived versions
+ boot-time reconciliation)".

## New invariants (what the code guarantees, and what it does not)

- **Never two documents with the same `(venueId, version)`** — database-enforced.
- **The pointer never moves backwards** — CAS-enforced.
- **The pointer may lag the log by at most the snapshots written between the crash
  and the next boot** — `db:check` reports those as `ORPHAN`, boot adopts them.
- **No atomicity between collections.** Between `insertOne` and the CAS the store is
  in a state the transaction used to make unobservable. It is bounded: the worst
  case is a venue whose first map is not yet visible in `/search` until the next
  boot (map reads are unaffected, and the next save adopts the orphan instead of
  wedging — with the old pointer-based numbering the same crash would loop
  `E11000` forever).

## Why this is safe here

- Zero delete paths in the service (versions are append-only; the log can only grow).
- The conflict-retry budget already existed (`SAVE_CONFLICT_RETRIES = 3`); two
  concurrent saves cannot exhaust it.
- The only multi-document write in `src/` was this save; nothing else loses atomicity.
- Driver defaults are valid on standalone MongoDB 7.0: retryable writes are
  supported since 6.0, `w: majority` degenerates to `w: 1`, read concern `local`
  is what the code already uses implicitly.

## Consequences

- **Lost:** cross-collection atomicity and any future rollback story. If a
  user story ever needs multi-document transactions again (e.g. a booking-adjacent
  write in this store), this ADR must be revisited and the `rs0` path reinstated
  (compose, CI, init container all deleted their replica-set code with it).
- **Lost:** redundancy. A volume loss is total data loss — there is no replica to
  promote and no transaction log to recover from. Expected for a generic subdomain
  store in this platform; operators must treat the shrine volume as the only copy.
- **Gained:** one fewer container everywhere (the `venue-db-init` sidecar and the
  `rs.initiate` dance disappear), a faster integration suite (standalone
  `mongodb-memory-server`), and a store that any plain `mongod` satisfies.
