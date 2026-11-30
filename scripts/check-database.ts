import { connectDatabase, disconnectDatabase } from '../src/database/mongo';

async function main(): Promise<void> {
  try {
    const db = await connectDatabase();
    await db.command({ ping: 1 });
    console.log('MongoDB connection is ready');
  } finally {
    await disconnectDatabase();
  }
}

main().catch((error: unknown) => {
  console.error('MongoDB connection failed:', error);
  process.exitCode = 1;
});
