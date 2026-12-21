import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createMongoJoinedSourceCommitStore,
  MongoProjectionStore,
  type MongoProjectionChangesRecord,
  type MongoProjectionStoreOptions,
  type MongoSourceCommitPatchPlanEvent
} from '@redemeine/projection-runtime-store-mongodb';
import { createProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import type { CommandStartedEvent, Db, Document, MongoClient } from 'mongodb';
import {
  approvalDigest,
  createTapewormMongoCompleteCommitRangeReader,
  decodeTapewormProjectionCommit,
  type JoinedApproval,
  type JoinedInventory,
  MongoProjectionTransportStore,
  type ProjectionTransportDocument,
  type TapewormProjectionCommit
} from '../src';
import type { State } from './joinSeedFixture';
import { assertMultiDefinitionState, firstScope, fixtureBindings, multiDefinitionFixture, secondScope } from './multiDefinitionFixture';
import { nativeJoinedInventory } from './nativeJoinedApprovalFixture';

async function mongoStore(db: Db, mongoClient: MongoClient, scope: typeof firstScope | typeof secondScope, joined: boolean) {
  const { projectionName: name, projectionGeneration: generation } = scope;
  const views = `${name}_views`;
  const members = `${name}_members`;
  const changes = db.collection<MongoProjectionChangesRecord>(name === 'first' ? 'first_history' : 'second_history');
  const plans: MongoSourceCommitPatchPlanEvent[] = [];
  const options: MongoProjectionStoreOptions<State> = {
    collection: db.collection(views),
    linkCollection: db.collection(`${name}_scalar`),
    changeCollection: changes,
    dedupeCollection: db.collection(`${name}_progress`),
    mongoClient,
    onSourceCommitPatchPlan: (plan) => plans.push(plan)
  };
  if (!joined) {
    const store = new MongoProjectionStore(options);
    return { store, changes, plans, inventory: undefined, initialize: () => store.initializeProjectionSourceCommitStore() };
  }
  const inventory: JoinedInventory = {
    projectionName: name,
    generation,
    links: await db.createCollection<Document & { _id: string }>(members),
    documents: await db.createCollection<Document & { _id: string }>(views)
  };
  const joinedStore = createMongoJoinedSourceCommitStore({ ...options, scope, joinMembershipCollection: db.collection(members) });
  return { ...joinedStore, inventory, changes, plans };
}

async function setup(db: Db, client: MongoClient, mixed: boolean) {
  const queue = `${db.databaseName}.multi`;
  const fixture = multiDefinitionFixture(queue, mixed);
  const { definitions, manifest } = fixture;
  const stores = [await mongoStore(db, client, firstScope, !mixed), await mongoStore(db, client, secondScope, true)] as const;
  const joinedInventories = stores.flatMap(({ inventory }) => (inventory ? [inventory] : []));
  const collection = db.collection<ProjectionTransportDocument>('transport');
  const approvals = db.collection<JoinedApproval>('approvals');
  const source = db.collection<TapewormProjectionCommit>('source');
  const reader = createTapewormMongoCompleteCommitRangeReader({ collection: source, partitionId: queue });
  const transport = new MongoProjectionTransportStore({
    collection,
    mongoClient: client,
    manifest,
    joinedInventories,
    joinedApprovals: approvals,
    cutoverReadiness: { reader }
  });
  const runtime = createProjectionCommitCoordinator({
    queueBindingId: queue,
    definitions,
    manifest,
    storeBindings: fixtureBindings(stores[0].store, stores[1].store),
    sourceOrder: transport,
    rangeReader: reader,
    maxCommits: 4,
    maxBytes: 100_000
  });
  await source.createIndex({ streamId: 1, commitSequence: 1 }, { name: 'sourceRange', unique: true });
  await installBaseline(transport, fixture);
  const approval = {
    _id: `joined_approval:${queue}`,
    kind: 'joined_approval' as const,
    queueBindingId: queue,
    manifestId: manifest.manifestId,
    registryGeneration: manifest.registryGeneration,
    approvalNamespace: approvals.namespace,
    transportNamespace: collection.namespace,
    approvedBy: 'test',
    approvedAt: new Date().toISOString(),
    inventories: joinedInventories.map(nativeJoinedInventory)
  };
  await approvals.insertOne({ ...approval, digest: approvalDigest(approval) });
  return { fixture, stores, transport, reader, source, queue, runtime };
}

async function installBaseline(transport: MongoProjectionTransportStore, fixture: ReturnType<typeof multiDefinitionFixture>) {
  const {
    manifest: { manifestId, registryGeneration, queueId },
    sourceId,
    strategyScope
  } = fixture;
  const timestamp = new Date().toISOString();
  await transport.installAcceptedBaseline({
    version: 2,
    kind: 'existing',
    queueBindingId: queueId,
    manifestId,
    registryGeneration,
    sourceId,
    startAnchor: 0,
    lastAcceptedSequence: -1,
    operator: 'test',
    acceptedAt: timestamp,
    acknowledgesUnverifiedHistoryAndCutoff: true,
    oldWriterStoppedBy: 'test',
    oldWriterStoppedAt: timestamp,
    queueTailReadinessReference: 'empty native fixture',
    strategyScope
  });
}

async function persist(f: Awaited<ReturnType<typeof setup>>, sequence: number) {
  const wire = f.fixture.makeWire(sequence);
  await f.source.insertOne(wire, { writeConcern: { w: 'majority' } });
  const decoded = decodeTapewormProjectionCommit(wire, wire.id);
  assert(decoded.status === 'valid');
  return decoded.commit;
}

async function assertSequence(f: Awaited<ReturnType<typeof setup>>, mixed: boolean) {
  const { fixture, stores, queue, transport } = f;
  const ports = [stores[0].store, stores[1].store] as const;
  const coverage = () => transport.loadCoveredThrough(queue, fixture.sourceId);
  const first = await persist(f, 0);
  const withheld = await f.runtime.process(first);
  assert.equal(withheld.status, 'retryable');
  assert.match(withheld.reason, /Join seed is not available/);
  assert.equal(await coverage(), null);
  assert.deepEqual(await Promise.all(stores.map(({ changes }) => changes.countDocuments())), [1, 0]);
  await assertMultiDefinitionState(fixture, ports, mixed, 0, false);
  fixture.allowSeed();
  assert.equal((await f.runtime.process(first)).status, 'completed');
  assert.equal(await coverage(), 0);
  assert.deepEqual(fixture.counts(), { firstCalls: 1, seedReads: 2 });
  assert.deepEqual(await Promise.all(stores.map(({ changes }) => changes.countDocuments())), [1, 1]);
  await assertMultiDefinitionState(fixture, ports, mixed, 0, true);
  const warm = await persist(f, 1);
  assert.equal((await f.runtime.process(warm)).status, 'completed');
  assert.equal(await coverage(), 1);
  assert.deepEqual(fixture.counts(), { firstCalls: 2, seedReads: 2 });
  assert.deepEqual(await Promise.all(stores.map(({ changes }) => changes.countDocuments())), [2, 2]);
  await assertMultiDefinitionState(fixture, ports, mixed, 1, true);
  assert(stores.every(({ plans }) => plans.at(-1)?.mode === 'delta'));
  const polled = await f.runtime.processPolled(warm);
  assert.deepEqual(
    polled.definitions.map(({ outcome }) => outcome.status),
    ['deduplicated', 'deduplicated']
  );
  assert.equal(polled.status, 'completed');
  assert.deepEqual(fixture.counts(), { firstCalls: 2, seedReads: 2 });
}

export async function runMultiDefinition(db: Db, client: MongoClient, mixed: boolean) {
  const fixture = await setup(db, client, mixed);
  const indexes: string[] = [];
  const probes: string[] = [];
  const monitor = ({ databaseName, command }: CommandStartedEvent) => {
    if (databaseName !== db.databaseName) return;
    if (command.createIndexes) indexes.push(command.createIndexes);
    if (command.update === '_redemeine_join_document_fences') probes.push(command.updates[0].q._id);
  };
  client.on('commandStarted', monitor);
  try {
    for (const { initialize } of fixture.stores) await initialize();
    assert.deepEqual(
      indexes.filter((name) => name.endsWith('_progress')),
      ['first_progress', 'boards_progress']
    );
    assert.deepEqual(
      probes,
      (mixed ? ['boards'] : ['first', 'boards']).map((name) => createHash('sha256').update(`${db.databaseName}.${name}_views`).digest('hex'))
    );
  } finally {
    client.off('commandStarted', monitor);
  }
  await assertSequence(fixture, mixed);
  return {
    name: mixed ? 'mixed-definition-bindings' : 'two-joined-definition-bindings',
    prefixDeduplicated: true,
    covered: 1,
    nativeDelta: true,
    portsReadyBeforeAdmission: true
  };
}
