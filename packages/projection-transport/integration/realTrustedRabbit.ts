import assert from 'node:assert/strict';
import { createProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import type { ChannelModel, ConfirmChannel } from 'amqplib';
import { type CommandStartedEvent, type Db, type MongoClient, MongoNetworkError } from 'mongodb';
import { ProjectionRabbitWorker, type RabbitSettlementEvent, SourceTailPoller, type TapewormProjectionCommit } from '../src';
import { assertDurable, type Fixture, prepareFixture, type Scenario } from './deliveryIoFixture';
import { adaptChannel } from './realStackFixtures';
import { waitForSettlement } from './settlementWait';

const scenario = { joined: true, recording: true };
const maxBytes = 100_000;
const targets = (sequence: number) => sequence % 2 ? ['A', 'C'] : ['A', 'B'];

// An explicit poll below covers unpublished commits without racing the delivery trace.
class ManualTail extends SourceTailPoller {
  override start(): void {}
}

async function openConsumer(rabbit: ChannelModel, fixture: Fixture, { loseAck = false, indexed = false } = {}) {
  const { definitions, manifest, transport, reader, sourceId, store } = fixture;
  const queue = manifest.queueId;
  const coordinator = createProjectionCommitCoordinator({ definitions, manifest, queueBindingId: queue,
    sourceOrder: transport, rangeReader: reader, store, maxCommits: 1, maxBytes });
  const tail = new ManualTail({ queueId: queue, sourceIds: [sourceId], transport, reader, coordinator, maxBytes,
    maxCommits: 1, maxPages: 4, intervalMs: 200,
    ...(indexed ? { rabbitPayloadTrust: 'indexed' } as const : {}), onFailure: () => undefined });
  const channel = await rabbit.createChannel();
  const adapter = adaptChannel(channel);
  const observations: RabbitSettlementEvent[] = [];
  const flags: boolean[] = [];
  const consume = adapter.consume;
  adapter.consume = (name, handler, options) => consume(name, (message) => {
    if (message) flags.push(message.fields.redelivered);
    handler(message);
  }, options);
  if (loseAck) adapter.ack = () => { throw new Error('test: lost channel before ACK reached broker'); };
  let release: (() => void) | undefined;
  const worker = new ProjectionRabbitWorker({ queue, deadLetterExchange: `${queue}.dlx`, deadLetterRoutingKey: 'failed',
    prefetch: 1, maxMessageBytes: maxBytes,
    retryBackoffMs: 100, coordinator, sourceTail: tail, initialize: () => transport.initialize(),
    scheduleRetry: async (_message, reason) => { throw new Error(reason); },
    observeSettlement: (event) => { observations.push(event); release?.(); } });
  try { await worker.start(adapter); } catch (error) { await channel.close(); throw error; }
  return {
    tail, flags,
    async next(): Promise<RabbitSettlementEvent> {
      if (!observations.length) await waitForSettlement(new Promise<void>((resolve) => { release = resolve; }), 5_000);
      return observations.shift()!;
    },
    async close() { try { await worker.stop(); } finally { await channel.close(); } }
  };
}

async function send(publisher: ConfirmChannel, queue: string, commit: TapewormProjectionCommit): Promise<void> {
  assert(publisher.sendToQueue(queue, Buffer.from(JSON.stringify(commit)), { messageId: commit.id, persistent: true }));
  await publisher.waitForConfirms();
}

async function persistCommit(fixture: Fixture, sequence: number, targetIds: string[]): Promise<TapewormProjectionCommit> {
  const commit = fixture.makeCommit(sequence, targetIds);
  await fixture.source.insertOne(commit, { writeConcern: { w: 'majority' } });
  return commit;
}

function traceSourceCommands(client: MongoClient, fixture: Fixture) {
  const commands: string[] = [];
  const monitor = ({ databaseName, commandName, command }: CommandStartedEvent) => {
    if (databaseName === fixture.source.dbName && [command[commandName], command.collection].includes(fixture.source.collectionName)) {
      commands.push(commandName);
    }
  };
  client.on('commandStarted', monitor);
  return { commands, close: () => client.off('commandStarted', monitor) };
}

async function assertWarmDelivery(client: MongoClient, fixture: Fixture, deliver: () => Promise<void>) {
  const probes = () => fixture.transportRows.find({ kind: 'source_probe' }).toArray();
  const before = await probes();
  const trace = traceSourceCommands(client, fixture);
  try {
    await deliver();
    assert.deepEqual(trace.commands, []);
    assert.deepEqual(await probes(), before);
    return { warmSourceCommands: trace.commands.length, warmProbeChanged: false };
  } finally { trace.close(); }
}

async function assertIndexedMismatch(client: MongoClient, rabbit: ChannelModel, publisher: ConfirmChannel,
  fixture: Fixture, config: Scenario, commit: TapewormProjectionCommit, targetIds: string[]) {
  const queue = fixture.manifest.queueId;
  const active = await openConsumer(rabbit, fixture, { indexed: true });
  const trace = traceSourceCommands(client, fixture);
  try {
    const altered = { ...commit, events: commit.events.map((event) => ({ ...event, payload: { targets: ['altered'] } })) };
    await send(publisher, queue, altered);
    const rejected = await active.next();
    // This consumer has no retry publisher; it must leave the rejected delivery unacknowledged.
    assert.equal(rejected.kind, 'settlement_uncertain');
    assert.match(rejected.reason ?? '', /does not match the complete indexed source commit/);
    assert(trace.commands.includes('find'), 'Indexed verification did not read the source');
    await assertDurable(fixture, config, commit, targetIds);
  } finally { trace.close(); await active.close(); }
  const redelivered = await publisher.get(queue, { noAck: true });
  assert(redelivered && redelivered.fields.redelivered && redelivered.properties.messageId === commit.id,
    'Broker did not requeue the rejected delivery when the unacknowledged channel closed');
  return { indexedMismatchRejected: true, indexedMismatchRedelivered: true };
}

async function assertCasConflicts(fixture: Fixture): Promise<void> {
  const scope = { queueBindingId: fixture.manifest.queueId, sourceId: fixture.sourceId };
  const advance = (expectedSequence: number | null, sequence: number) =>
    fixture.transport.advanceCoverage({ ...scope, expectedSequence, sequence });
  await assert.rejects(advance(3, 5), /must be contiguous/);
  await assert.rejects(advance(4, 5), /compare-and-advance conflict/);
  await assert.rejects(advance(null, 4), /compare-and-advance conflict/);
  assert.equal(await fixture.transport.loadCoveredThrough(scope.queueBindingId, scope.sourceId), 3);
}

function loseCoverageReply(fixture: Fixture, sequence: number) {
  const { transportRows } = fixture;
  const updateOne = transportRows.updateOne.bind(transportRows);
  let lost = false;
  transportRows.updateOne = async (...args) => {
    const result = await updateOne(...args);
    if (typeof args[0]._id === 'string' && args[0]._id.startsWith('coverage:') && args[0].sequence === sequence - 1) {
      lost = true;
      assert.equal(result.modifiedCount, 1);
      throw new MongoNetworkError('test: coverage write applied but its response was lost');
    }
    return result;
  };
  return () => { transportRows.updateOne = updateOne; assert(lost); };
}

async function checkDeliveries(client: MongoClient, fixture: Fixture, publisher: ConfirmChannel,
  active: Awaited<ReturnType<typeof openConsumer>>, persist: (sequence: number) => Promise<TapewormProjectionCommit>) {
  const queue = fixture.manifest.queueId;
  const deliver = async (commit: TapewormProjectionCommit) => {
    await send(publisher, queue, commit);
    assert.equal((await active.next()).kind, 'ack');
    await assertDurable(fixture, scenario, commit, targets(commit.commitSequence));
  };
  await deliver(await persist(1));
  await deliver(await persist(2)); // Establish [A,B] with a warm consumer.
  const warm = await persist(3);
  const warmEvidence = await assertWarmDelivery(client, fixture, () => deliver(warm)); // Change to [A,C].
  await assertCasConflicts(fixture);
  const skipped = await persist(4);
  const latest = await persist(5);
  const trace = traceSourceCommands(client, fixture);
  try {
    await deliver(latest);
    assert(trace.commands.includes('find'), 'Gap recovery did not use indexed source');
  } finally { trace.close(); }
  assert.equal(await fixture.changes.countDocuments({ commitId: skipped.id, commitSequence: 4 }), 1);
  const unpublished = await persist(6);
  assert.equal(await active.tail.pollOnce(), 'caught_up');
  await assertDurable(fixture, scenario, unpublished, targets(6));
  return { warmEvidence, unpublished };
}

async function checkRedelivery(rabbit: ChannelModel, publisher: ConfirmChannel, fixture: Fixture,
  persist: (sequence: number) => Promise<TapewormProjectionCommit>) {
  const queue = fixture.manifest.queueId;
  const uncertain = await openConsumer(rabbit, fixture, { loseAck: true });
  let commit: TapewormProjectionCommit;
  try {
    commit = await persist(7);
    const assertLost = loseCoverageReply(fixture, 7);
    await send(publisher, queue, commit);
    assert.equal((await uncertain.next()).kind, 'ack_uncertain');
    assertLost();
    await assertDurable(fixture, scenario, commit, targets(7));
  } finally { await uncertain.close(); }
  const rebound = await openConsumer(rabbit, fixture);
  try {
    assert.equal((await rebound.next()).kind, 'ack');
    assert.deepEqual(rebound.flags, [true]);
    await assertDurable(fixture, scenario, commit, targets(7));
    await fixture.approvals.updateOne({ _id: `joined_approval:${queue}` }, { $set: { approvedBy: 'changed', digest: `sha256:${'0'.repeat(64)}` } });
    await send(publisher, queue, await persist(8));
    const rejected = await rebound.next();
    assert.equal(rejected.kind, 'settlement_uncertain');
    assert.match(rejected.reason ?? '', /approval identity differs/);
    await assertDurable(fixture, scenario, commit, targets(7));
    assert.equal(await fixture.changes.countDocuments({ commitSequence: 8 }), 0);
  } finally { await rebound.close(); }
  await assert.rejects(openConsumer(rabbit, fixture), /approval identity differs/);
}

export async function checkRealTrustedRabbit(client: MongoClient, db: Db, rabbit: ChannelModel, publisher: ConfirmChannel, queue: string) {
  const fixture = await prepareFixture(db, client, queue, scenario);
  await fixture.store.initializeProjectionSourceCommitStore();
  const persist = (sequence: number) => persistCommit(fixture, sequence, targets(sequence));
  const active = await openConsumer(rabbit, fixture);
  const { warmEvidence, unpublished } = await checkDeliveries(client, fixture, publisher, active, persist)
    .finally(() => active.close());
  const indexed = await assertIndexedMismatch(client, rabbit, publisher, fixture, scenario, unpublished, targets(6));
  await checkRedelivery(rabbit, publisher, fixture, persist);
  return { ...warmEvidence, ...indexed, covered: 7, recoveredGap: 4, polled: 6,
    coverageReconciled: true, brokerRedelivered: true, approvalChangeRejected: true };
}

export async function checkRealDirectRabbit(client: MongoClient, db: Db, rabbit: ChannelModel, publisher: ConfirmChannel, queue: string) {
  const config = { joined: false, recording: true };
  try {
    const fixture = await prepareFixture(db, client, queue, config);
    await fixture.store.initializeProjectionSourceCommitStore();
    const active = await openConsumer(rabbit, fixture);
    const deliver = async (commit: TapewormProjectionCommit) => {
      await send(publisher, queue, commit);
      assert.equal((await active.next()).kind, 'ack');
      await assertDurable(fixture, config, commit, []);
    };
    let warm: TapewormProjectionCommit;
    let evidence: Awaited<ReturnType<typeof assertWarmDelivery>>;
    try {
      await deliver(await persistCommit(fixture, 1, []));
      warm = await persistCommit(fixture, 2, []);
      evidence = await assertWarmDelivery(client, fixture, () => deliver(warm));
    } finally { await active.close(); }
    const indexed = await assertIndexedMismatch(client, rabbit, publisher, fixture, config, warm, []);
    return { ...evidence, ...indexed };
  } finally { await db.dropDatabase(); }
}
