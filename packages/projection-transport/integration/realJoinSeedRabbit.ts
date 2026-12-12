import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connect, type ConfirmChannel } from 'amqplib';
import type { CommandStartedEvent, Db, MongoClient } from 'mongodb';
import {
  decodeMongoProjectionChangesReceipt, createMongoJoinedSourceCommitStore, type MongoProjectionChangesRecord,
  type ProjectionDocumentRecord, type ProjectionJoinMembershipRecord
} from '@redemeine/projection-runtime-store-mongodb';
import { createProjectionCommitCoordinator, joinSeedDeployments } from '@redemeine/projection-worker-core';
import {
  normalizeProjectionRegistryDefinitions, projectionDefinitionHash, projectionDefinitionRegistryDigest,
  projectionQueueRegistryDigest, projectionRuntimeConfigurationDigest, ProjectionRabbitWorker, SourceTailPoller,
  type RabbitDelivery, type RabbitSettlementEvent, type TapewormProjectionCommit
} from '../src';
import { orderId } from './joinMembershipFixture';
import { evidence, generation, type State, viewFixture } from './joinSeedFixture';
import { joinBindingConfiguration, seedJoinBinding } from './realJoinBinding';
import { deliverTail } from './realJoinRabbit';
import { adaptChannel } from './realStackFixtures';
import { waitForSettlement } from './settlementWait';

async function setupSeedRabbit(db: Db, client: MongoClient, source: string, queue: string, attachAt = 1) {
  const producer = db.collection<{ _id: string; state: { booking: { total: number } }; through: number; streamId: string }>('producer');
  const provideSeed = () => producer.insertOne({ _id: orderId, state: { booking: { total: 30 } }, through: attachAt, streamId: source });
  if (attachAt === 1) await provideSeed();
  let reads = 0;
  const { definition, reader: provider } = viewFixture(async (id) => {
    reads += 1;
    const row = await producer.findOne({ _id: id }, { readConcern: { level: 'majority' } });
    return row && { state: row.state, provenance: evidence(id, 'projection',
      { kind: 'throughCommit', streamId: row.streamId, commitSequence: row.through }) };
  });
  const definitions = [{ definition, generation, projectionChanges: 'join-changes', joinSeedReaders: [provider] }];
  const base = joinBindingConfiguration(true, true, source, queue).manifest;
  const config = normalizeProjectionRegistryDefinitions(definitions, [{}]);
  const artifact = base.identity.executableCodeArtifactDigest;
  const entries = [{ ...base.definitions[0]!, generation, joinSeeds: joinSeedDeployments([provider]),
    definitionHash: projectionDefinitionHash(config[0]!, artifact) }];
  const registry = { ...base, definitions: entries, identity: { ...base.identity,
    normalizedDefinitionRegistryDigest: projectionDefinitionRegistryDigest(entries),
    normalizedRuntimeConfigurationDigest: projectionRuntimeConfigurationDigest(config) } };
  const { manifestId: _, ...body } = registry;
  const manifest = { ...body, manifestId: projectionQueueRegistryDigest(body) };
  const setup = await seedJoinBinding(db, client, true, manifest, source, true, false, {
    scope: { projectionName: definition.name, generation },
    eventAt: (sequence) => sequence === attachAt ? { type: 'assign', payload: { to: 'C', amount: 5 } }
      : { type: 'delta', payload: { amount: 7 } }
  });
  const changes = db.collection<MongoProjectionChangesRecord>('changes');
  const bootstrap = createMongoJoinedSourceCommitStore<State>({
    scope: { projectionName: definition.name, projectionGeneration: generation, joinSeedVersion: 1 },
    collection: db.collection<ProjectionDocumentRecord<State>>('views'),
    linkCollection: db.collection('scalar'), joinMembershipCollection: db.collection<ProjectionJoinMembershipRecord>('members'),
    dedupeCollection: db.collection('progress'), changeCollection: changes, mongoClient: client });
  return { setup, ...bootstrap, changes, manifest, definitions, readCount: () => reads, provideSeed };
}

type BoundSeed = Awaited<ReturnType<typeof setupSeedRabbit>>;

async function openTrustedConsumer(channel: ConfirmChannel, bound: BoundSeed, source: string) {
  const { setup: { sourceOrder, indexed: { reader } }, store, manifest, definitions } = bound;
  const queue = manifest.queueId;
  const maxBytes = 100_000;
  const coordinator = createProjectionCommitCoordinator({ manifest, definitions, queueBindingId: queue, sourceOrder, store,
    rangeReader: reader, maxCommits: 4, maxBytes });
  const sourceTail = new SourceTailPoller({ queueId: queue, sourceIds: [source], transport: sourceOrder, reader, coordinator,
    maxCommits: 4, maxBytes, maxPages: 1, intervalMs: 60_000, onFailure: () => undefined });
  await channel.assertExchange(`${queue}.dlx`, 'direct', { durable: true, arguments: {} });
  await channel.assertQueue(queue, { durable: true, deadLetterExchange: `${queue}.dlx`, deadLetterRoutingKey: 'failed' });
  const adapter = adaptChannel(channel);
  const flags: boolean[] = [];
  const consume = adapter.consume;
  adapter.consume = (name, handler, options) => consume(name, (message) => {
    if (message) flags.push(message.fields.redelivered);
    handler(message);
  }, options);
  let release: (() => void) | undefined;
  let failed: RabbitDelivery | undefined;
  const settlements: RabbitSettlementEvent[] = [];
  const worker = new ProjectionRabbitWorker({ queue, deadLetterExchange: `${queue}.dlx`, deadLetterRoutingKey: 'failed',
    prefetch: 1, maxMessageBytes: maxBytes, retryBackoffMs: 100, coordinator, sourceTail,
    initialize: bound.initialize,
    scheduleRetry: async (message, reason) => { failed = message; throw new Error(reason); },
    observeSettlement: (event) => { settlements.push(event); release?.(); } });
  await worker.start(adapter);
  return {
    flags, worker,
    async next() {
      if (!settlements.length) await waitForSettlement(new Promise<void>((resolve) => { release = resolve; }), 10_000);
      return settlements.shift()!;
    },
    redeliverFailed() {
      // The retry publisher was unavailable. Requeue the still-unacknowledged delivery on this
      // channel so a new worker's indexed bootstrap cannot apply it before Rabbit redelivers.
      assert(failed);
      adapter.nack(failed, false, true);
    }
  };
}

async function send(channel: ConfirmChannel, queue: string, commit: TapewormProjectionCommit) {
  assert(channel.sendToQueue(queue, Buffer.from(JSON.stringify(commit)), { persistent: true, messageId: commit.id }));
  await channel.waitForConfirms();
}

async function durableSeedState(bound: BoundSeed, db: Db, source: string) {
  const { setup: { docs, links, sourceOrder }, changes, manifest } = bound;
  return {
    covered: await sourceOrder.loadCoveredThrough(manifest.queueId, source),
    progress: await db.collection('progress').findOne({ sourceId: source }),
    documents: await docs.find().sort({ _id: 1 }).toArray(),
    memberships: await links.find().toArray(),
    receipts: await changes.find().sort({ commitSequence: 1 }).toArray()
  };
}

async function checkTrustedAttach(client: MongoClient, db: Db, bound: BoundSeed, source: string, channel: ConfirmChannel,
  consumer: Awaited<ReturnType<typeof openTrustedConsumer>>) {
  const { indexed: { collection, tail }, collection: transport } = bound.setup;
  const queue = bound.manifest.queueId;
  await collection.insertMany(tail, { writeConcern: { w: 'majority' } });
  const [warm, attach] = tail;
  await send(channel, queue, warm!);
  assert.equal((await consumer.next()).kind, 'ack');
  const before = await durableSeedState(bound, db, source);
  assert.equal(before.covered, 1);
  const probes = () => transport.find({ kind: 'source_probe' }).toArray();
  const previousProbes = await probes();
  const sourceCommands: string[] = [];
  const monitor = ({ databaseName, commandName, command }: CommandStartedEvent) => {
    if (databaseName === db.databaseName && [command[commandName], command.collection].includes(collection.collectionName)) {
      sourceCommands.push(commandName);
    }
  };
  client.on('commandStarted', monitor);
  try {
    await send(channel, queue, attach!);
    const failure = await consumer.next();
    assert.equal(failure.kind, 'settlement_uncertain');
    assert.match(failure.reason ?? '', /Join seed is not available/);
    assert.equal(bound.readCount(), 1);
    assert.deepEqual(await durableSeedState(bound, db, source), before);

    await bound.provideSeed();
    consumer.redeliverFailed();
    assert.equal((await consumer.next()).kind, 'ack');
    const applied = await durableSeedState(bound, db, source);
    assertTrustedSeedApplied(applied, source);
    await send(channel, queue, attach!);
    assert.equal((await consumer.next()).kind, 'ack');
    assert.deepEqual(await durableSeedState(bound, db, source), applied);
    assert.deepEqual(consumer.flags, [false, false, true, false]);
    assert.equal(bound.readCount(), 2);
    assert.deepEqual(sourceCommands, []);
    assert.deepEqual(await probes(), previousProbes);
    return { name: 'rabbit-trusted-seeded-attach', providerReads: bound.readCount(), sourceCommands: sourceCommands.length,
      failedSeedUnacknowledged: true, rolledBack: true, brokerRedelivered: true, replayDidNotReseed: true, covered: applied.covered };
  } finally { client.off('commandStarted', monitor); }
}

function assertTrustedSeedApplied(applied: Awaited<ReturnType<typeof durableSeedState>>, source: string) {
  assert.equal(applied.covered, 2);
  assert.equal(applied.progress?.commitSequence, 2);
  assert.equal(applied.documents.find(({ _id }) => _id === 'C')?.state.total, 30);
  const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 2 });
  assert.deepEqual(applied.memberships[0]?.seeds, [{ targetDocumentId: 'C', provenance: proof }]);
  assert.deepEqual(applied.receipts.map(({ commitSequence }) => commitSequence), [1, 2]);
  const receipt = decodeMongoProjectionChangesReceipt(applied.receipts[1]!);
  assert(receipt.kind === 'projection_changes');
  assert.deepEqual(receipt.targets.find(({ targetDocumentId }) => targetDocumentId === 'C')?.transitions[0]?.joinSeeds, [proof]);
}

export async function runTrustedJoinSeedRabbit(db: Db, client: MongoClient, uri: string) {
  const source = randomUUID();
  const queue = `${db.databaseName}.trusted_initialize`;
  const bound = await setupSeedRabbit(db, client, source, queue, 2);
  const rabbit = await connect(uri.replace('localhost', '127.0.0.1'));
  try {
    const channel = await rabbit.createConfirmChannel();
    const consumer = await openTrustedConsumer(channel, bound, source);
    try { return await checkTrustedAttach(client, db, bound, source, channel, consumer); } finally {
      await consumer.worker.stop();
      await channel.deleteQueue(queue);
      await channel.deleteExchange(`${queue}.dlx`);
    }
  } finally { await rabbit.close(); }
}

export async function runJoinSeedRabbit(db: Db, client: MongoClient, uri: string) {
  const source = randomUUID();
  const queue = `${db.databaseName}.initialize`;
  const { setup, store, changes, manifest, definitions, readCount, initialize } = await setupSeedRabbit(db, client, source, queue);
  const { indexed: { reader }, sourceOrder, links } = setup;
  const failures: string[] = [];
  const coordinator = createProjectionCommitCoordinator({ manifest, definitions, queueBindingId: queue, sourceOrder, store,
    rangeReader: reader, maxCommits: 4, maxBytes: 100_000 });
  const sourceTail = new SourceTailPoller({ queueId: queue, sourceIds: [source], transport: sourceOrder, reader, coordinator,
    maxCommits: 4, maxBytes: 100_000, maxPages: 1, intervalMs: 60_000, onFailure: (error) => failures.push(error.message) });
  const rabbit = await connect(uri.replace('localhost', '127.0.0.1'));
  try {
    const channel = await rabbit.createConfirmChannel();
    await deliverTail(channel, queue, setup, (observeSettlement) => new ProjectionRabbitWorker({
      queue, deadLetterExchange: `${queue}.dlx`, deadLetterRoutingKey: 'failed', prefetch: 1, maxMessageBytes: 100_000,
      retryBackoffMs: 100, coordinator, sourceTail, initialize: async () => { await initialize(); await sourceOrder.initialize(); }, observeSettlement,
      scheduleRetry: async () => { throw new Error('Unexpected retry in initialization stack.'); }
    }));
    await channel.close();
    const covered = await sourceOrder.loadCoveredThrough(queue, source);
    assert.equal(covered, 2);
    assert.deepEqual(failures, []);
    assert.equal(readCount(), 1);
    assert.equal((await setup.docs.findOne({ _id: 'C' }))?.state.total, 37);
    const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 1 });
    assert.deepEqual((await links.findOne())?.seeds, [{ targetDocumentId: 'C', provenance: proof }]);
    const receipts = (await changes.find().sort({ commitSequence: 1 }).toArray()).map(decodeMongoProjectionChangesReceipt);
    assert.deepEqual(receipts.map(({ commitSequence }) => commitSequence), [1, 2]);
    const seedReceipt = receipts[0];
    assert(seedReceipt?.kind === 'projection_changes');
    assert.deepEqual(seedReceipt.targets.find(({ targetDocumentId }) => targetDocumentId === 'C')?.transitions[0]?.joinSeeds, [proof]);
    assert.equal(reader.getIndexName(), 'sourceRange');
    return { name: 'rabbit-native-seeded-attach', index: reader.getIndexName(), providerReads: readCount(),
      acknowledgements: 1, covered, total: 37, receipts: [1, 2] };
  } finally { await rabbit.close(); }
}
