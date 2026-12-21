import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { MongoClient } from 'mongodb';
import EventStore, { type ICommit } from 'tapeworm';
import MongoTapewormPersistence from 'tapeworm_persistence_store_mongodb';
import { createTapewormMongoCompleteCommitRangeReader } from '../src';
import { PARTITION_ID, SOURCE_ID, tapewormCommit, type StackEvent } from './realStackFixtures';
import { runJoinedSeedScenario } from './realJoinedSeedScenario';

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
};

const mongoUri = required('REDEMEINE_MONGO_URI');
const evidencePath = required('REDEMEINE_EVIDENCE_PATH');
const gitSha = required('REDEMEINE_GIT_SHA');
const databaseName = `redemeine_projection_transport_${Date.now()}`;

async function source(client: MongoClient, name: string) {
  const db = client.db(name);
  const partition = await (Reflect.construct(EventStore, [new MongoTapewormPersistence(db)]) as InstanceType<typeof EventStore>).openPartition(PARTITION_ID);
  const collection = db.collection<ICommit<StackEvent>>(`tw_${PARTITION_ID}_commits`);
  const reader = createTapewormMongoCompleteCommitRangeReader({ collection, partitionId: PARTITION_ID });
  await reader.initialize();
  return { db, partition, source: collection, reader };
}

async function verifyRange(reader: Awaited<ReturnType<typeof source>>['reader']) {
  const page = await reader.readCompleteRange({ sourceId: SOURCE_ID, afterSequence: null, throughSequence: 1, maxCommits: 2, maxBytes: 1_048_576 });
  assert.equal(page.status, 'complete');
  const counts = page.commits.map(({ commit }) => commit.events.length);
  assert.deepEqual(counts, [2, 1]);
  assert.equal(reader.getQueryObservation().maxReturnedBytes, page.encodedByteLength);
  assert.equal(reader.getQueryObservation().maxReturnedDocuments, 2);
  return counts;
}

async function verifyHistory(ctx: Awaited<ReturnType<typeof source>>) {
  await ctx.partition.append([tapewormCommit(0, [1, 1])]);
  await ctx.partition.append([tapewormCommit(1, [1])]);
  await ctx.partition.append([tapewormCommit(2, [1]), tapewormCommit(3, [1])]);
  const seed = await runJoinedSeedScenario(ctx);
  const gapId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await ctx.source.insertMany([
    { ...tapewormCommit(0, [1]), streamId: gapId, id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa0' },
    { ...tapewormCommit(2, [1]), streamId: gapId, id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2' }
  ]);
  const page = await ctx.reader.readCompleteRange({ sourceId: gapId, afterSequence: 0, throughSequence: 2, maxCommits: 2, maxBytes: 1_048_576 });
  assert.equal(page.status, 'incomplete');
  return { seed, gapStatus: page.status };
}

async function verifyWriter(client: MongoClient) {
  const { partition, source: collection, db, reader } = await source(client, databaseName);
  await partition.append([tapewormCommit(0, [1, 1])]);
  const first = await collection.findOne({ streamId: SOURCE_ID, commitSequence: 0 });
  assert(first?.events.length === 2, 'Published Tapeworm writer did not persist complete sequence0.');
  await partition.append([tapewormCommit(1, [1])]);
  const sliced = await partition.queryStream?.(SOURCE_ID, 1);
  assert(sliced?.[0]?.events.length === 1, 'Published Tapeworm sliced query behavior was not observed.');
  const persisted = await collection.find({ streamId: SOURCE_ID }).sort({ commitSequence: 1 }).toArray();
  assert(persisted.length === 2 && persisted[0]?.events.length === 2, 'Published Tapeworm writer did not persist complete commits.');

  const indexes = await collection.listIndexes().toArray();
  const rangeIndex = indexes.find((index) => Object.keys(index.key ?? {}).join(',') === 'streamId,commitSequence');
  assert(rangeIndex?.name, 'Tapeworm range index missing after writer initialization.');
  const explain = await collection
    .find({ streamId: SOURCE_ID, commitSequence: { $gt: -1, $lte: 1 } })
    .sort({ commitSequence: 1 })
    .hint(rangeIndex.name)
    .limit(3)
    .batchSize(1)
    .explain('executionStats');
  const server = await db.admin().command({ buildInfo: 1 });
  assert.equal(rangeIndex.unique, true);
  assert(JSON.stringify(explain.queryPlanner.winningPlan).includes('IXSCAN'), 'Expected indexed range scan.');
  return {
    mongoServer: server.version,
    databaseName,
    multiEventCount: first.events.length,
    slicedQueryObserved: true,
    index: { name: rangeIndex.name, key: rangeIndex.key, unique: rangeIndex.unique, collation: rangeIndex.collation ?? 'default' },
    query: {
      filter: { streamId: SOURCE_ID, commitSequence: { $gt: -1, $lte: 1 } },
      sort: { commitSequence: 1 },
      hint: rangeIndex.name,
      limit: 3,
      batchSize: 1,
      winningPlan: explain.queryPlanner.winningPlan
    },
    eventCounts: await verifyRange(reader)
  };
}

async function run() {
  const client = new MongoClient(mongoUri, { monitorCommands: true });
  const databases = [databaseName, `${databaseName}_history`];
  try {
    const writer = await verifyWriter(client);
    const history = await verifyHistory(await source(client, `${databaseName}_history`));
    return { writer, history };
  } finally {
    try {
      for (const name of databases) assert(await client.db(name).dropDatabase());
      const remaining = await client.db('admin').admin().listDatabases();
      assert(!remaining.databases.some(({ name }) => databases.includes(name)));
    } finally {
      await client.close();
    }
  }
}

const evidence = await run();
await writeFile(evidencePath, JSON.stringify({ ...evidence, gitSha, mongoImage: required('REDEMEINE_MONGO_DIGEST'), logicalCleanupVerified: true }), {
  flag: 'wx'
});
