import app from './app';
import { connectDatabase } from './database/mongo';
import { ensureIndexes } from './database/indexes';

const port = Number(process.env.PORT || 3000);

// Boot contract: the service provisions its own indexes before it listens.
// Fail-fast — without the unique `venueId + version` index the map-conflict
// path cannot trigger, and without `2dsphere` geo search silently degrades.
connectDatabase()
  .then((db) => ensureIndexes(db))
  .then(() => {
    app.listen(port, () => console.log(`Server listening on port ${port}`));
  })
  .catch((error: unknown) => {
    console.error('MongoDB boot failed (connection or index provisioning):', error);
    process.exitCode = 1;
  });
