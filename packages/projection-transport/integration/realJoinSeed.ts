import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Db, MongoClient } from 'mongodb';
import {
  decodeMongoProjectionChangesReceipt,
  createMongoJoinedSourceCommitStore,
  type MongoProjectionChangesRecord,
  type ProjectionDocumentRecord,
  type ProjectionJoinMembershipRecord
} from '@redemeine/projection-runtime-store-mongodb';
import { createProjectionCommitCoordinator, joinSeedDeployments } from '@redemeine/projection-worker-core';
import {
  normalizeProjectionRegistryDefinitions,
  projectionDefinitionHash,
  projectionDefinitionRegistryDigest,
  projectionQueueRegistryDigest,
  projectionRuntimeConfigurationDigest,
  decodeTapewormProjectionCommit,
  type TapewormProjectionCommit
} from '../src';
import { orderId } from './joinMembershipFixture';
import { evidence, generation, type State, viewFixture } from './joinSeedFixture';
import { joinBindingConfiguration, seedJoinBinding } from './realJoinBinding';

async function setupSeed(db: Db, client: MongoClient, source: string, queue: string, attachAt = 1) {
  const producer = db.collection<{ _id: string; state: { booking: { total: number } }; through: number; streamId: string }>('producer');
  const provideSeed = () => producer.insertOne({ _id: orderId, state: { booking: { total: 30 } }, through: attachAt, streamId: source });
  if (attachAt === 1) await provideSeed();
  let reads = 0;
  const { definition, reader: provider } = viewFixture(async (id) => {
    reads += 1;
    const row = await producer.findOne({ _id: id }, { readConcern: { level: 'majority' } });
    return row && { state: row.state, provenance: evidence(id, 'projection', { kind: 'throughCommit', streamId: row.streamId, commitSequence: row.through }) };
  });
  const definitions = [{ definition, generation, projectionChanges: 'join-changes', joinSeedReaders: [provider] }];
  const base = joinBindingConfiguration(true, true, source, queue).manifest;
  const config = normalizeProjectionRegistryDefinitions(definitions, [{}]);
  const artifact = base.identity.executableCodeArtifactDigest;
  const entries = [
    { ...base.definitions[0]!, generation, joinSeeds: joinSeedDeployments([provider]), definitionHash: projectionDefinitionHash(config[0]!, artifact) }
  ];
  const registry = {
    ...base,
    definitions: entries,
    identity: {
      ...base.identity,
      normalizedDefinitionRegistryDigest: projectionDefinitionRegistryDigest(entries),
      normalizedRuntimeConfigurationDigest: projectionRuntimeConfigurationDigest(config)
    }
  };
  const { manifestId: _, ...body } = registry;
  const manifest = { ...body, manifestId: projectionQueueRegistryDigest(body) };
  const setup = await seedJoinBinding(db, client, true, manifest, source, true, false, {
    scope: { projectionName: definition.name, generation },
    eventAt: (sequence) => (sequence === attachAt ? { type: 'assign', payload: { to: 'C', amount: 5 } } : { type: 'delta', payload: { amount: 7 } })
  });
  const changes = db.collection<MongoProjectionChangesRecord>('changes');
  const bootstrap = createMongoJoinedSourceCommitStore<State>({
    scope: { projectionName: definition.name, projectionGeneration: generation, joinSeedVersion: 1 },
    collection: db.collection<ProjectionDocumentRecord<State>>('views'),
    linkCollection: db.collection('scalar'),
    joinMembershipCollection: db.collection<ProjectionJoinMembershipRecord>('members'),
    dedupeCollection: db.collection('progress'),
    changeCollection: changes,
    mongoClient: client
  });
  return { setup, ...bootstrap, changes, manifest, definitions, readCount: () => reads, provideSeed };
}

type BoundSeed = Awaited<ReturnType<typeof setupSeed>>;

async function durableSeedState(bound: BoundSeed, db: Db, source: string) {
  const {
    setup: { docs, links, sourceOrder },
    changes,
    manifest
  } = bound;
  return {
    covered: await sourceOrder.loadCoveredThrough(manifest.queueId, source),
    progress: await db.collection('progress').findOne({ sourceId: source }),
    documents: await docs.find().sort({ _id: 1 }).toArray(),
    memberships: await links.find().toArray(),
    receipts: await changes.find().sort({ commitSequence: 1 }).toArray()
  };
}

function assertSeedApplied(applied: Awaited<ReturnType<typeof durableSeedState>>, source: string) {
  assert.equal(applied.covered, 2);
  assert.equal(applied.progress?.commitSequence, 2);
  assert.equal(applied.documents.find(({ _id }) => _id === 'C')?.state.total, 30);
  const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 2 });
  assert.deepEqual(applied.memberships[0]?.seeds, [{ targetDocumentId: 'C', provenance: proof }]);
  assert.deepEqual(
    applied.receipts.map(({ commitSequence }) => commitSequence),
    [1, 2]
  );
  const receipt = decodeMongoProjectionChangesReceipt(applied.receipts[1]!);
  assert(receipt.kind === 'projection_changes');
  assert.deepEqual(receipt.targets.find(({ targetDocumentId }) => targetDocumentId === 'C')?.transitions[0]?.joinSeeds, [proof]);
}

function decodeSeedCommit(wire: TapewormProjectionCommit) {
  const decoded = decodeTapewormProjectionCommit(wire, wire.id);
  assert(decoded.status === 'valid');
  return decoded.commit;
}

export async function runSeedAttach(db: Db, client: MongoClient, retry: boolean) {
  const source = randomUUID();
  const queue = `${db.databaseName}.initialize`;
  const bound = await setupSeed(db, client, source, queue, retry ? 2 : 1);
  const { setup, store, manifest, definitions, readCount, initialize } = bound;
  const {
    indexed: { reader, collection, tail },
    sourceOrder
  } = setup;
  const coordinator = createProjectionCommitCoordinator({
    manifest,
    definitions,
    queueBindingId: queue,
    sourceOrder,
    store,
    rangeReader: reader,
    maxCommits: 4,
    maxBytes: 100_000
  });
  await initialize();
  await sourceOrder.initialize();
  await collection.insertMany(tail, { writeConcern: { w: 'majority' } });
  const process = (wire: TapewormProjectionCommit) => coordinator.process(decodeSeedCommit(wire));
  if (retry) {
    assert.equal((await process(tail[0]!)).status, 'completed');
    const before = await durableSeedState(bound, db, source);
    assert.equal(before.covered, 1);
    const failure = await process(tail[1]!);
    assert.equal(failure.status, 'retryable');
    assert.match(failure.reason, /Join seed is not available/);
    assert.equal(readCount(), 1);
    assert.deepEqual(await durableSeedState(bound, db, source), before);
    await bound.provideSeed();
    assert.equal((await process(tail[1]!)).status, 'completed');
    const applied = await durableSeedState(bound, db, source);
    assertSeedApplied(applied, source);
    assert.equal((await process(tail[1]!)).status, 'completed');
    assert.deepEqual(await durableSeedState(bound, db, source), applied);
    assert.equal(readCount(), 2);
    return { name: 'seed-retry', providerReads: readCount(), rolledBack: true, replayDidNotReseed: true, covered: applied.covered };
  }
  const result = await process(tail[1]!);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.deepEqual(result.processedSequences, [1, 2]);
  return assertGapSeed(source, bound);
}

async function assertGapSeed(source: string, bound: BoundSeed) {
  const {
    setup,
    changes,
    manifest: { queueId: queue },
    readCount
  } = bound;
  const {
    indexed: { reader },
    sourceOrder,
    links
  } = setup;
  const covered = await sourceOrder.loadCoveredThrough(queue, source);
  assert.equal(covered, 2);
  assert.equal(readCount(), 1);
  assert.equal((await setup.docs.findOne({ _id: 'C' }))?.state.total, 37);
  const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 1 });
  assert.deepEqual((await links.findOne())?.seeds, [{ targetDocumentId: 'C', provenance: proof }]);
  const receipts = (await changes.find().sort({ commitSequence: 1 }).toArray()).map(decodeMongoProjectionChangesReceipt);
  assert.deepEqual(
    receipts.map(({ commitSequence }) => commitSequence),
    [1, 2]
  );
  const seedReceipt = receipts[0];
  assert(seedReceipt?.kind === 'projection_changes');
  assert.deepEqual(seedReceipt.targets.find(({ targetDocumentId }) => targetDocumentId === 'C')?.transitions[0]?.joinSeeds, [proof]);
  assert.equal(reader.getIndexName(), 'sourceRange');
  return { name: 'native-seeded-attach', index: reader.getIndexName(), providerReads: readCount(), covered, total: 37, receipts: [1, 2] };
}
