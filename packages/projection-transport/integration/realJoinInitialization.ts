import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import {
  decodeMongoProjectionChangesReceipt,
  createMongoJoinedSourceCommitStore,
  type MongoProjectionChangesRecord,
  type ProjectionDocumentRecord,
  type ProjectionJoinMembershipRecord
} from '@redemeine/projection-runtime-store-mongodb';
import { MongoClient, type Db } from 'mongodb';
import { createInMemoryJoinedSourceCommitStore } from '../../projection-runtime-store-inmemory/src';
import { orderId } from './joinMembershipFixture';
import { evidence, generation, read, type Backend, type State } from './joinSeedFixture';
import { applyFixtureTurn } from './witnessFixtureTurn';
import { inheritedSeedHistoryField, historyRequest, seedHistoryBoundary, seedHistoryOwnership, seedWriteMetadataBoundary } from './joinSeedReviewBoundaries';
import { writeEnvelopeRouting } from './joinSeedWriteEnvelopes';

const seedScope = { projectionName: 'boards', projectionGeneration: generation, joinSeedVersion: 1 } as const;

function memory<TState = State>(): Backend<TState> {
  const { store, readChanges } = createInMemoryJoinedSourceCommitStore<TState>(seedScope);
  return { store: () => store, history: async () => readChanges() };
}

function mongo<TState = State>(db: Db, client: MongoClient): Backend<TState> {
  const changes = db.collection<MongoProjectionChangesRecord>('changes');
  const store = () =>
    createMongoJoinedSourceCommitStore({
      scope: seedScope,
      collection: db.collection<ProjectionDocumentRecord<TState>>('boards'),
      joinMembershipCollection: db.collection<ProjectionJoinMembershipRecord>('memberships'),
      linkCollection: db.collection('legacy_scalar'),
      dedupeCollection: db.collection('progress'),
      changeCollection: changes,
      mongoClient: client
    }).store;
  return {
    store,
    history: async () =>
      (await changes.find({ kind: 'projection_changes' }).toArray())
        .map(decodeMongoProjectionChangesReceipt)
        .filter((entry) => entry.kind === 'projection_changes')
  };
}

async function allCases(backend: () => Backend, client?: MongoClient) {
  await seedHistoryBoundary(backend());
  await seedHistoryOwnership(backend());
  for (const versioned of [false, true]) await inheritedSeedHistoryField(backend(), versioned);
  await seedWriteMetadataBoundary(backend());
  for (const mode of ['ordinary', 'versioned', 'proxy', 'proxy-ordinary-fields'] as const) {
    await writeEnvelopeRouting(backend(), mode, client);
  }
}

async function rollback(db: Db, client: MongoClient) {
  await db.createCollection('changes', { validator: { _id: '__never_write_this_receipt__' } });
  const backend = mongo(db, client);
  const streamId = randomUUID();
  const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId, commitSequence: 0 });
  const request = historyRequest(streamId, proof);
  const result = await applyFixtureTurn(backend.store(), request);
  assert.equal(result.status, 'rejected');
  assert.match(result.reason, /121/);
  const rejected = await read(backend, streamId, 'a');
  assert.equal(rejected.row.revision, null);
  assert.equal(rejected.progress, null);
  assert.equal(rejected.states[0], null);
  assert.equal((await backend.history()).length, 0);
  await db.command({ collMod: 'changes', validator: {} });
  assert.equal((await applyFixtureTurn(backend.store(), request)).status, 'committed');
  const saved = await read(backend, streamId, 'a');
  assert.equal(saved.states[0]?.total, 25);
  assert.deepEqual(saved.row.seeds, [{ targetDocumentId: 'a', provenance: proof }]);
  return saved.progress;
}

async function main() {
  await allCases(memory);
  console.log('Join seed storage: in-memory scenarios passed.');
  const uri = process.env.REDEMEINE_MONGO_URI;
  if (!uri) return;
  const client = new MongoClient(uri, { monitorCommands: true });
  const databases: Db[] = [];
  let mongoVersion: string | undefined;
  let committedSequence;
  function db() {
    const temporary = client.db(`cdyb_${randomUUID().replaceAll('-', '')}`);
    databases.push(temporary);
    return temporary;
  }
  try {
    mongoVersion = (await client.db('admin').command({ buildInfo: 1 })).version;
    await allCases(() => mongo(db(), client), client);
    committedSequence = await rollback(db(), client);
  } finally {
    for (const database of databases) assert(await database.dropDatabase());
    const remaining = await client.db('admin').admin().listDatabases();
    assert(!remaining.databases.some(({ name }) => databases.some((database) => database.databaseName === name)));
    await client.close();
  }
  const output = process.env.REDEMEINE_JOIN_INITIALIZATION_EVIDENCE_PATH;
  if (output)
    await writeFile(
      output,
      JSON.stringify({
        gitSha: process.env.REDEMEINE_GIT_SHA,
        seedStorage: ['history', 'ownership', 'metadata', 'envelopes'],
        committedAfterRollback: committedSequence,
        mongo: mongoVersion,
        logicalCleanupVerified: true
      }),
      { flag: 'wx' }
    );
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
