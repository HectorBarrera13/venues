import app from './app';
import { connectDatabase } from './database/mongo';
import { ensureIndexes } from './database/indexes';
import { reconcileMapPointers } from './database/reconcile';

const port = Number(process.env.PORT || 3000);

// Boot contract: the service provisions its own indexes before it listens.
// Fail-fast — without the unique `venueId + version` index the map-conflict
// path cannot trigger, and without `2dsphere` geo search silently degrades.
// Then it reconciles map pointers (ADR-002): the store has no transactions, so
// a crash between the snapshot insert and the pointer CAS is repaired here.
connectDatabase()
  .then(async (db) => {
    await ensureIndexes(db);
    const reconciled = await reconcileMapPointers(db);
    if (reconciled > 0) console.log(`Reconciled ${reconciled} stale venue map pointer(s)`);
  })
  .then(() => {
    app.listen(port, () => console.log(`Server listening on port ${port}`));
  })
  .catch((error: unknown) => {
    console.error('MongoDB boot failed (connection, index provisioning or reconcile):', error);
    process.exitCode = 1;
  });
