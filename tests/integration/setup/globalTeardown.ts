import type { MongoMemoryServer } from 'mongodb-memory-server';

export default async function globalTeardown(): Promise<void> {
  const mongod = (globalThis as { __VENUES_MONGO__?: MongoMemoryServer }).__VENUES_MONGO__;
  if (mongod) await mongod.stop();
}
