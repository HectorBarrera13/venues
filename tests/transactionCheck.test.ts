import { checkTransactions, PROBE_ID_PREFIX } from '../src/database/transactionCheck';

type Owner = { _id: string; name: string };

/**
 * Minimal MongoClient double with real commit/rollback semantics: writes made
 * inside a transaction are staged and only applied when the callback resolves.
 */
function fakeClient({ setName = 'rs0', transactional = true }: { setName?: string; transactional?: boolean } = {}) {
  const owners = new Map<string, Owner>();
  let staged: Map<string, Owner> | null = null;

  const ownersCollection = {
    insertOne: jest.fn(async (doc: Owner) => {
      (staged ?? owners).set(doc._id, doc);
      return { acknowledged: true };
    }),
    findOne: jest.fn(async (filter: { _id: string }) => owners.get(filter._id) ?? null),
    deleteMany: jest.fn(async (filter: { _id: { $regex: string } }) => {
      const pattern = new RegExp(filter._id.$regex);
      for (const id of [...owners.keys()]) if (pattern.test(id)) owners.delete(id);
      return { deletedCount: 0 };
    }),
  };

  const db = {
    command: jest.fn(async () => (setName ? { setName } : {})),
    collection: () => ownersCollection,
  };

  return {
    owners,
    db: () => db,
    startSession: jest.fn(() => ({
      withTransaction: jest.fn(async (fn: () => Promise<unknown>) => {
        if (!transactional) return fn();
        staged = new Map<string, Owner>();
        try {
          const result = await fn();
          for (const [id, owner] of staged) owners.set(id, owner);
          return result;
        } finally {
          staged = null;
        }
      }),
      endSession: async () => undefined,
    })),
    ownersCollection,
  };
}

describe('checkTransactions (VEN-701)', () => {
  it('reports the replica set, a committed write and a rolled-back write', async () => {
    const client = fakeClient();
    await expect(checkTransactions(client as any)).resolves.toEqual({
      replicaSet: 'rs0',
      committed: true,
      rolledBack: true,
    });
  });

  it('removes every probe document it wrote', async () => {
    const client = fakeClient();
    await checkTransactions(client as any);
    expect([...client.owners.keys()].filter((id) => id.startsWith(PROBE_ID_PREFIX))).toEqual([]);
  });

  it('fails fast on a standalone server, before writing anything', async () => {
    const client = fakeClient({ setName: '' });
    await expect(checkTransactions(client as any)).rejects.toThrow(/not running as a replica set/);
    expect(client.startSession).not.toHaveBeenCalled();
  });

  it('detects a store that ignores rollbacks', async () => {
    const client = fakeClient({ transactional: false });
    const result = await checkTransactions(client as any);
    expect(result.rolledBack).toBe(false);
  });
});
