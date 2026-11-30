import type { Collection, Document } from 'mongodb';
import { COLLECTIONS, connectDatabase, disconnectDatabase } from '../src/database/mongo';
import {
  MAP_VERSION_INDEXES,
  VENUE_INDEXES,
  indexSignature,
} from '../src/database/indexes';

/**
 * Store verifier (`npm run db:check`). With the native driver there is no ORM
 * schema to diff against, so `documents.ts` + the index contract in
 * `indexes.ts` ARE the schema: this script pings MongoDB and asserts every
 * contract index against `collection.indexes()`, reporting what is missing or
 * diverges. It exits with code 1 on any difference, so CI can gate on it.
 */
interface ContractIndex {
  collection: string;
  expected: Document;
}

function contract(): ContractIndex[] {
  return [
    ...VENUE_INDEXES.map((expected) => ({
      collection: COLLECTIONS.venues,
      expected: expected as unknown as Document,
    })),
    ...MAP_VERSION_INDEXES.map((expected) => ({
      collection: COLLECTIONS.mapVersions,
      expected: expected as unknown as Document,
    })),
  ];
}

async function verify(): Promise<number> {
  const db = await connectDatabase();
  await db.command({ ping: 1 });
  console.log('MongoDB connection is ready');

  // ADR-002: the store is a single standalone instance by design (no replica
  // set, no multi-document transactions). A replica set is not an error — it
  // just means someone deployed something else — so this only reports.
  const hello = (await db.command({ hello: 1 })) as { setName?: string; msg?: string };
  const topology = hello.setName ? `replica set "${hello.setName}"` : 'standalone (by design, ADR-002)';
  console.log(`Topology: ${topology}`);

  const byCollection = new Map<string, Collection<Document>>();
  const actualOf = async (name: string): Promise<Document[]> => {
    if (!byCollection.has(name)) byCollection.set(name, db.collection<Document>(name));
    return (await byCollection.get(name)!.indexes()) as Document[];
  };

  let differences = 0;
  for (const { collection, expected } of contract()) {
    const actual = await actualOf(collection);
    const name = String(expected.name);
    const found = actual.find((index) => index.name === name);
    if (found) {
      if (indexSignature(found) === indexSignature(expected)) {
        console.log(`OK      ${collection}.${name}`);
      } else {
        differences += 1;
        console.log(`DIFIERE ${collection}.${name}`);
        console.log(`        contract: ${indexSignature(expected)}`);
        console.log(`        store:    ${indexSignature(found)}`);
      }
    } else {
      differences += 1;
      // Same spec under a different name is a Prisma-era leftover: boot's
      // ensureIndexes replaces it, but until then the contract is not met.
      const sameSpec = actual.find((index) => indexSignature(index) === indexSignature(expected));
      console.log(
        sameSpec
          ? `FALTA   ${collection}.${name} (same spec exists as ${String(sameSpec.name)})`
          : `FALTA   ${collection}.${name} (${indexSignature(expected)})`
      );
    }
  }

  // Extra named indexes (beyond _id_ and the contract) are reported, not fatal.
  for (const name of [COLLECTIONS.venues, COLLECTIONS.mapVersions]) {
    const expectedNames = new Set(
      contract()
        .filter((entry) => entry.collection === name)
        .map((entry) => String(entry.expected.name))
    );
    const extras = (await actualOf(name))
      .map((index) => String(index.name))
      .filter((indexName) => indexName !== '_id_' && !expectedNames.has(indexName));
    if (extras.length > 0) console.log(`EXTRA   ${name}: ${extras.join(', ')}`);
  }

  // Orphan snapshots (log ahead of the pointer) are the accepted crash window
  // of ADR-002, repaired by reconcileMapPointers on boot: reported, not fatal.
  const orphans = await db.collection(COLLECTIONS.mapVersions).aggregate<{
    _id: string;
    highest: number;
    pointer: number;
  }>([
    { $group: { _id: '$venueId', highest: { $max: '$version' } } },
    { $lookup: { from: COLLECTIONS.venues, localField: '_id', foreignField: '_id', as: 'venue' } },
    { $unwind: '$venue' },
    { $match: { $expr: { $lt: ['$venue.latestMapVersion', '$highest'] } } },
    { $project: { highest: 1, pointer: '$venue.latestMapVersion' } },
  ]).toArray();
  for (const orphan of orphans) {
    console.log(`ORPHAN  venue ${orphan._id}: log holds v${orphan.highest}, pointer at v${orphan.pointer}`);
  }
  if (orphans.length > 0) console.log('        (reconcileMapPointers adopts these on the next boot — see ADR-002)');

  return differences;
}

verify()
  .then((differences) => {
    if (differences > 0) {
      console.error(`${differences} index difference(s): run \`npm run db:indexes\` or restart the API.`);
      process.exitCode = 1;
      return;
    }
    console.log('All contract indexes are present and identical.');
  })
  .catch((error: unknown) => {
    console.error('MongoDB check failed:', error);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
