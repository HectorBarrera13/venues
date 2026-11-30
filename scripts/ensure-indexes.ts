import { disconnectDatabase, getDb } from '../src/database/mongo';
import { ensureIndexes, MAP_VERSION_INDEXES, VENUE_INDEXES } from '../src/database/indexes';

async function main(): Promise<void> {
  try {
    await ensureIndexes(getDb());
    const names = [...VENUE_INDEXES, ...MAP_VERSION_INDEXES].map((index) => index.name).join(', ');
    console.log(`Store indexes ready: ${names}`);
  } finally {
    await disconnectDatabase();
  }
}

main().catch((error: unknown) => {
  console.error('Creating store indexes failed:', error);
  process.exitCode = 1;
});
