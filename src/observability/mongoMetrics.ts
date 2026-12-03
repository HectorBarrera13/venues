import { metrics, type Histogram, type Meter, type UpDownCounter } from '@opentelemetry/api';
import type { MongoClient } from 'mongodb';

const KNOWN_COLLECTIONS = new Set(['venues', 'venue_owners', 'map_versions']);

interface MongoInstruments {
  operationDuration: Histogram;
  connectionCount: UpDownCounter;
}

const instrumentCache = new WeakMap<Meter, MongoInstruments>();
const attachedClients = new WeakSet<MongoClient>();

function getMongoInstruments(): MongoInstruments {
  const meter = metrics.getMeter('venue-service');
  const existing = instrumentCache.get(meter);
  if (existing) {
    return existing;
  }

  const created: MongoInstruments = {
    operationDuration: meter.createHistogram('db.client.operation.duration', {
      description: 'Duration of MongoDB client operations',
      unit: 's',
      advice: {
        explicitBucketBoundaries: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      },
    }),
    connectionCount: meter.createUpDownCounter('db.client.connection.count', {
      description: 'Number of MongoDB client connections currently checked out',
      unit: '{connection}',
    }),
  };

  instrumentCache.set(meter, created);
  return created;
}

function extractCollectionName(commandName: string, command: Record<string, unknown>): string | undefined {
  const target = command[commandName];
  if (typeof target === 'string' && KNOWN_COLLECTIONS.has(target)) {
    return target;
  }
  return undefined;
}

/**
 * Attaches MongoDB driver command and connection-pool listeners to record
 * bounded operation duration and pool usage metrics without exposing queries.
 */
export function attachMongoMetrics(client: MongoClient): void {
  if (attachedClients.has(client)) {
    return;
  }
  attachedClients.add(client);

  const inFlightCollections = new Map<number, string | undefined>();

  client.on('commandStarted', (event) => {
    const collection = extractCollectionName(event.commandName, event.command);
    inFlightCollections.set(event.requestId, collection);
  });

  client.on('commandSucceeded', (event) => {
    const collection = inFlightCollections.get(event.requestId);
    inFlightCollections.delete(event.requestId);
    const { operationDuration } = getMongoInstruments();
    operationDuration.record(event.duration / 1000, {
      'db.system': 'mongodb',
      'db.operation.name': event.commandName,
      ...(collection ? { 'db.collection.name': collection } : {}),
      status: 'ok',
    });
  });

  client.on('commandFailed', (event) => {
    const collection = inFlightCollections.get(event.requestId);
    inFlightCollections.delete(event.requestId);
    const { operationDuration } = getMongoInstruments();
    operationDuration.record(event.duration / 1000, {
      'db.system': 'mongodb',
      'db.operation.name': event.commandName,
      ...(collection ? { 'db.collection.name': collection } : {}),
      status: 'error',
    });
  });

  client.on('connectionCheckedOut', () => {
    const { connectionCount } = getMongoInstruments();
    connectionCount.add(1, { 'db.system': 'mongodb', state: 'used' });
  });

  client.on('connectionCheckedIn', () => {
    const { connectionCount } = getMongoInstruments();
    connectionCount.add(-1, { 'db.system': 'mongodb', state: 'used' });
  });
}
