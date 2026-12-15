import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { connect, type ConfirmChannel } from 'amqplib';
import {
  createMongoJoinedSourceCommitStore, MongoProjectionStore, type MongoProjectionChangesRecord,
  type MongoProjectionStoreOptions, type MongoSourceCommitPatchPlanEvent
} from '@redemeine/projection-runtime-store-mongodb';
import { createProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import type { CommandStartedEvent, Db, Document, MongoClient } from 'mongodb';
import {
  approvalDigest, createTapewormMongoCompleteCommitRangeReader, decodeTapewormProjectionCommit, type JoinedApproval, type JoinedInventory,
  MongoProjectionTransportStore, ProjectionRabbitWorker, SourceTailPoller,
  type ProjectionTransportDocument, type RabbitDelivery, type RabbitSettlementEvent, type TapewormProjectionCommit
} from '../src';
import type { State } from './joinSeedFixture';
import { assertMultiDefinitionState, firstScope, fixtureBindings, multiDefinitionFixture, secondScope } from './multiDefinitionFixture';
import { nativeJoinedInventory } from './nativeJoinedApprovalFixture';
import { adaptChannel } from './realStackFixtures';
import { waitForSettlement } from './settlementWait';

async function mongoStore(db: Db, mongoClient: MongoClient, scope: typeof firstScope | typeof secondScope, joined: boolean) {
  const { projectionName: name, projectionGeneration: generation } = scope;
  const views = `${name}_views`;
  const members = `${name}_members`;
  const changes = db.collection<MongoProjectionChangesRecord>(name === 'first' ? 'first_history' : 'second_history');
  const plans: MongoSourceCommitPatchPlanEvent[] = [];
  const options: MongoProjectionStoreOptions<State> = {
    collection: db.collection(views), linkCollection: db.collection(`${name}_scalar`), changeCollection: changes,
    dedupeCollection: db.collection(`${name}_progress`), mongoClient, onSourceCommitPatchPlan: (plan) => plans.push(plan)
  };
  if (!joined) {
    const store = new MongoProjectionStore(options);
    return { store, changes, plans, inventory: undefined, initialize: () => store.initializeProjectionSourceCommitStore() };
  }
  const inventory: JoinedInventory = { projectionName: name, generation,
    links: await db.createCollection<Document & { _id: string }>(members),
    documents: await db.createCollection<Document & { _id: string }>(views) };
  const joinedStore = createMongoJoinedSourceCommitStore({ ...options, scope, joinMembershipCollection: db.collection(members) });
  return { ...joinedStore, inventory, changes, plans };
}

async function setup(db: Db, client: MongoClient, mixed: boolean) {
  const queue = `${db.databaseName}.multi`;
  const fixture = multiDefinitionFixture(queue, mixed);
  const { definitions, manifest, sourceId, strategyScope } = fixture;
  const stores = [await mongoStore(db, client, firstScope, !mixed), await mongoStore(db, client, secondScope, true)] as const;
  const joinedInventories = stores.flatMap(({ inventory }) => inventory ? [inventory] : []);
  const collection = db.collection<ProjectionTransportDocument>('transport');
  const approvals = db.collection<JoinedApproval>('approvals');
  const source = db.collection<TapewormProjectionCommit>('source');
  const reader = createTapewormMongoCompleteCommitRangeReader({ collection: source, partitionId: queue });
  const transport = new MongoProjectionTransportStore({ collection, mongoClient: client, manifest, joinedInventories,
    joinedApprovals: approvals, cutoverReadiness: { reader } });
  const runtime = createProjectionCommitCoordinator({ queueBindingId: queue, definitions, manifest,
    storeBindings: fixtureBindings(stores[0].store, stores[1].store), sourceOrder: transport,
    rangeReader: reader, maxCommits: 4, maxBytes: 100_000 });
  const { manifestId, registryGeneration } = manifest;
  await source.createIndex({ streamId: 1, commitSequence: 1 }, { name: 'sourceRange', unique: true });
  const timestamp = new Date().toISOString();
  await transport.installAcceptedBaseline({ version: 2, kind: 'existing', queueBindingId: queue, manifestId, registryGeneration,
    sourceId, startAnchor: 0, lastAcceptedSequence: -1, operator: 'test', acceptedAt: timestamp, acknowledgesUnverifiedHistoryAndCutoff: true,
    oldWriterStoppedBy: 'test', oldWriterStoppedAt: timestamp, queueTailReadinessReference: 'empty native fixture', strategyScope });
  const approval = { _id: `joined_approval:${queue}`, kind: 'joined_approval' as const, queueBindingId: queue, manifestId,
    registryGeneration, approvalNamespace: approvals.namespace, transportNamespace: collection.namespace,
    approvedBy: 'test', approvedAt: timestamp, inventories: joinedInventories.map(nativeJoinedInventory) };
  await approvals.insertOne({ ...approval, digest: approvalDigest(approval) });
  return { fixture, stores, transport, reader, source, queue, runtime };
}

async function openConsumer(channel: ConfirmChannel, f: Awaited<ReturnType<typeof setup>>, mixed: boolean) {
  const { queue, stores, reader, runtime: coordinator, transport } = f;
  const exchange = `${queue}.dlx`;
  await channel.assertExchange(exchange, 'direct', { durable: true });
  await channel.assertQueue(queue, { durable: true, deadLetterExchange: exchange, deadLetterRoutingKey: 'failed' });
  const failures: Error[] = [];
  const sourceTail = new SourceTailPoller({ queueId: queue, sourceIds: [f.fixture.sourceId], transport, reader, coordinator,
    onFailure: (error) => failures.push(error),
    ...(mixed ? { rabbitPayloadTrust: 'indexed' } : {}), maxCommits: 4, maxBytes: 100_000, maxPages: 1, intervalMs: 60_000 });
  const adapter = adaptChannel(channel);
  const consume = adapter.consume;
  const redeliveries: boolean[] = [];
  adapter.consume = (name, handler, options) => consume(name, (message) => {
    if (message) redeliveries.push(message.fields.redelivered);
    handler(message);
  }, options);
  const settlements: RabbitSettlementEvent[] = [];
  let release: (() => void) | undefined;
  let failed: RabbitDelivery | undefined;
  const worker = new ProjectionRabbitWorker({ queue, deadLetterExchange: exchange, deadLetterRoutingKey: 'failed', prefetch: 1,
    maxMessageBytes: 100_000, retryBackoffMs: 100, coordinator, sourceTail,
    initialize: async () => { for (const { initialize } of stores) await initialize(); },
    scheduleRetry: async (message, reason) => { failed = message; throw new Error(reason); },
    observeSettlement: (event) => { settlements.push(event); release?.(); } });
  await worker.start(adapter);
  return { worker, exchange, redeliveries, failures, async next() {
    if (!settlements.length) await waitForSettlement(new Promise<void>((resolve) => { release = resolve; }), 10_000);
    return settlements.shift()!;
  }, retry() { assert(failed); adapter.nack(failed, false, true); } };
}

async function publish(channel: ConfirmChannel, f: Awaited<ReturnType<typeof setup>>, sequence: number) {
  const commit = f.fixture.makeWire(sequence);
  await f.source.insertOne(commit, { writeConcern: { w: 'majority' } });
  assert(channel.sendToQueue(f.queue, Buffer.from(JSON.stringify(commit)), { persistent: true, messageId: commit.id }));
  await channel.waitForConfirms();
  return commit;
}

async function assertBrokerSequence(channel: ConfirmChannel, f: Awaited<ReturnType<typeof setup>>, mixed: boolean,
  consumer: Awaited<ReturnType<typeof openConsumer>>) {
  const { fixture, stores, queue, transport } = f;
  const ports = [stores[0].store, stores[1].store] as const;
  const coverage = () => transport.loadCoveredThrough(queue, fixture.sourceId);
  await publish(channel, f, 0);
  const withheld = await consumer.next();
  assert.equal(withheld.kind, 'settlement_uncertain');
  assert.match(withheld.reason ?? '', /Join seed is not available/);
  assert.equal(await coverage(), null);
  assert.deepEqual(await Promise.all(stores.map(({ changes }) => changes.countDocuments())), [1, 0]);
  await assertMultiDefinitionState(fixture, ports, mixed, 0, false);
  fixture.allowSeed();
  consumer.retry();
  assert.equal((await consumer.next()).kind, 'ack');
  assert.equal(await coverage(), 0);
  assert.deepEqual(fixture.counts(), { firstCalls: 1, seedReads: 2 });
  assert.deepEqual(await Promise.all(stores.map(({ changes }) => changes.countDocuments())), [1, 1]);
  await assertMultiDefinitionState(fixture, ports, mixed, 0, true);
  const warm = await publish(channel, f, 1);
  assert.equal((await consumer.next()).kind, 'ack');
  assert.equal(await coverage(), 1);
  assert.deepEqual(fixture.counts(), { firstCalls: 2, seedReads: 2 });
  assert.deepEqual(consumer.redeliveries, [false, true, false]);
  assert.deepEqual(consumer.failures, []);
  assert.deepEqual(await Promise.all(stores.map(({ changes }) => changes.countDocuments())), [2, 2]);
  await assertMultiDefinitionState(fixture, ports, mixed, 1, true);
  assert(stores.every(({ plans }) => plans.at(-1)?.mode === 'delta'));
  const decoded = decodeTapewormProjectionCommit(warm, warm.id);
  assert(decoded.status === 'valid');
  const polled = await f.runtime.processPolled(decoded.commit);
  assert.deepEqual(polled.definitions.map(({ outcome }) => outcome.status), ['deduplicated', 'deduplicated']);
  assert.equal(polled.status, 'completed');
  assert.deepEqual(fixture.counts(), { firstCalls: 2, seedReads: 2 });
}

async function assertReadyConsumer(db: Db, client: MongoClient, channel: ConfirmChannel, f: Awaited<ReturnType<typeof setup>>, mixed: boolean) {
  const indexes: string[] = [];
  const probes: string[] = [];
  const monitor = ({ databaseName, command }: CommandStartedEvent) => {
    if (databaseName !== db.databaseName) return;
    if (command.createIndexes) indexes.push(command.createIndexes);
    if (command.update === '_redemeine_join_document_fences') probes.push(command.updates[0].q._id);
  };
  client.on('commandStarted', monitor);
  try {
    const consumer = await openConsumer(channel, f, mixed);
    try {
      assert.deepEqual(indexes.filter((name) => name.endsWith('_progress')), ['first_progress', 'boards_progress']);
      assert.deepEqual(probes, (mixed ? ['boards'] : ['first', 'boards']).map((name) =>
        createHash('sha256').update(`${db.databaseName}.${name}_views`).digest('hex')));
      return consumer;
    } catch (error) {
      await consumer.worker.stop();
      throw error;
    }
  } finally { client.off('commandStarted', monitor); }
}

export async function runMultiDefinitionRabbit(db: Db, client: MongoClient, uri: string, mixed: boolean) {
  const fixture = await setup(db, client, mixed);
  const rabbit = await connect(uri.replace('localhost', '127.0.0.1'));
  try {
    const channel = await rabbit.createConfirmChannel();
    const consumer = await assertReadyConsumer(db, client, channel, fixture, mixed);
    try { await assertBrokerSequence(channel, fixture, mixed, consumer); } finally {
      await consumer.worker.stop();
      await channel.deleteQueue(fixture.queue);
      await channel.deleteExchange(consumer.exchange);
      await channel.close();
    }
    return { name: mixed ? 'rabbit-mixed-definition-bindings' : 'rabbit-two-joined-definition-bindings',
      prefixDeduplicated: true, ackAfterAll: true, brokerRedelivered: true, covered: 1, nativeDelta: true, portsReadyBeforeAdmission: true };
  } finally { await rabbit.close(); }
}
