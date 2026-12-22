import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { MongoClient, type CommandFailedEvent, type Db } from 'mongodb';
import { MongoProjectionStore, type ProjectionDocumentRecord } from '../src';
import { checkRealFineGrainedChanges } from './realFineGrainedChanges';

const uri = process.env.REDEMEINE_MONGO_URI;
assert(uri, 'REDEMEINE_MONGO_URI is required');
const client = new MongoClient(uri, { monitorCommands: true });
const db = client.db(`redemeine_projection_${Date.now()}`);

async function checkAtomicRetry(db: Db, store: MongoProjectionStore) {
  let failures = 0;
  const monitor = ({ commandName }: CommandFailedEvent) => {
    if (commandName === 'commitTransaction') failures++;
  };
  await db.admin().command({
    configureFailPoint: 'failCommand',
    mode: { times: 1 },
    data: { failCommands: ['commitTransaction'], closeConnection: true }
  });
  client.on('commandFailed', monitor);
  const checkpoint = { sequence: 1 };
  try {
    await store.commitAtomic({
      documents: [{ documentId: 'target', state: { value: 1 }, checkpoint }],
      links: [{ aggregateType: 'Order', aggregateId: 'one', targetDocId: 'target' }],
      cursorKey: 'cursor',
      cursor: checkpoint,
      dedupe: { upserts: [{ key: 'dedupe', checkpoint }] }
    });
  } finally {
    client.off('commandFailed', monitor);
  }
  assert.equal(failures, 1);
  assert.deepEqual(await store.load('target'), { value: 1 });
  assert.equal(await store.resolveTarget('Order', 'one'), 'target');
  assert.deepEqual(await store.getCheckpoint('cursor'), checkpoint);
  assert.deepEqual(await store.getDedupeCheckpoint('dedupe'), checkpoint);
  return failures;
}

async function checkBson(store: MongoProjectionStore) {
  const date = new Date('2027-01-02T12:34:56.000Z');
  for (const state of [{ quantity: -0 }, { quantity: +0 }, { date }, { nested: { date }, quantity: 1 }]) {
    await store.save('bson', state, { sequence: 1 });
    assert.deepEqual(await store.load('bson'), state);
  }
  await store.delete('bson');
  assert.equal(await store.load('bson'), null);
  const checkpoint = { sequence: 2 };
  await assert.rejects(
    store.commitAtomic({
      documents: [
        { documentId: 'target', state: { value: 2 }, checkpoint },
        { documentId: 'oversized', state: { payload: 'x'.repeat(2 ** 24 + 65536) }, checkpoint }
      ],
      links: [],
      cursorKey: 'cursor',
      cursor: checkpoint,
      dedupe: { upserts: [] }
    }),
    /BSON|too large|maximum size/i
  );
  assert.deepEqual(await store.load('target'), { value: 1 });
  assert.equal(await store.load('oversized'), null);
  assert.deepEqual(await store.getCheckpoint('cursor'), { sequence: 1 });
}

try {
  const store = new MongoProjectionStore({
    collection: db.collection<ProjectionDocumentRecord>('documents'),
    linkCollection: db.collection('links'),
    dedupeCollection: db.collection('dedupe'),
    mongoClient: client
  });
  const mongoVersion = (await db.admin().command({ buildInfo: 1 })).version;
  await checkRealFineGrainedChanges(db, client);
  const driverUnknownCommitRetries = await checkAtomicRetry(db, store);
  await checkBson(store);
  assert(await db.dropDatabase());
  assert(!(await db.admin().listDatabases()).databases.some(({ name }) => name === db.databaseName));
  console.log(
    JSON.stringify({
      databaseName: db.databaseName,
      mongoVersion,
      driverVersion: createRequire(import.meta.url)('mongodb/package.json').version,
      driverUnknownCommitRetries,
      checks: ['guarded-array-write', 'atomic-many-rollback', 'bson-crud', 'atomic-link-cursor-dedupe', 'oversized-batch-rejection'],
      cleanup: 'database-dropped'
    })
  );
} finally {
  await client.close();
}
