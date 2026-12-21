import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { MongoClient } from 'mongodb';
import EventStore, { type ICommit } from 'tapeworm';
import MongoTapewormPersistence from 'tapeworm_persistence_store_mongodb';
import { createTapewormMongoCompleteCommitRangeReader, MongoProjectionTransportStore, type ProjectionTransportDocument } from '../src';
import { PARTITION_ID, SOURCE_ID, stackManifest, tapewormCommit, toProjectionCommit, type StackEvent } from './realStackFixtures';
import { checkRealChangeRecordingAdmission } from './realChangeRecordingAdmission';
import { checkAccepted } from './realAcceptedStack';
import { checkDirectCoverage, checkJoinedCoverage } from './realCoverage';

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
};

const mongoUri = required('REDEMEINE_MONGO_URI');
const evidencePath = required('REDEMEINE_EVIDENCE_PATH');
const gitSha = required('REDEMEINE_GIT_SHA');
const databaseName = `redemeine_projection_transport_${Date.now()}`;

async function verifyReducedRegistry(client: MongoClient) {
  const manifest = stackManifest('registry');
  const options = { collection: client.db(databaseName).collection<ProjectionTransportDocument>('registry_transport'), mongoClient: client };
  await new MongoProjectionTransportStore({ ...options, manifest }).initialize();
  const reduced = { ...manifest, definitions: manifest.definitions.slice(0, -1) };
  await assert.rejects(new MongoProjectionTransportStore({ ...options, manifest: reduced }).initialize(), /Immutable projection registry binding mismatch/);
  return true;
}

async function source(client: MongoClient, name: string) {
  const db = client.db(name);
  const partition = await (Reflect.construct(EventStore, [new MongoTapewormPersistence(db)]) as InstanceType<typeof EventStore>).openPartition(PARTITION_ID);
  const collection = db.collection<ICommit<StackEvent>>(`tw_${PARTITION_ID}_commits`);
  const reader = createTapewormMongoCompleteCommitRangeReader({ collection, partitionId: PARTITION_ID });
  await reader.initialize();
  return { db, partition, source: collection, reader, mongo: client };
}

async function verifyWriter(client: MongoClient) {
  const { partition, source: collection, db, reader } = await source(client, databaseName);
  await partition.append([tapewormCommit(0, [1, 1])]);
  const first = await collection.findOne({ streamId: SOURCE_ID, commitSequence: 0 });
  assert(first?.events.length === 2, 'Published Tapeworm writer did not persist complete sequence0.');
  const changeRecordingAdmissionTrace = await checkRealChangeRecordingAdmission(client, db, reader, toProjectionCommit(first));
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
    changeRecordingAdmissionTrace
  };
}

async function run() {
  const client = new MongoClient(mongoUri, { monitorCommands: true });
  const databases = [databaseName, `${databaseName}_accepted`, `${databaseName}_direct`];
  try {
    const writer = await verifyWriter(client);
    const reducedRegistryRejected = await verifyReducedRegistry(client);
    const joined = await checkJoinedCoverage(client, client.db(databaseName));
    const direct = await checkDirectCoverage(client, client.db(`${databaseName}_direct`));
    const accepted = await checkAccepted(await source(client, `${databaseName}_accepted`));
    return { writer, reducedRegistryRejected, joined, direct, accepted };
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
