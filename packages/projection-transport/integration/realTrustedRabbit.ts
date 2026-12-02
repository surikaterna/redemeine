import assert from 'node:assert/strict';
import { createProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import type { ChannelModel, ConfirmChannel } from 'amqplib';
import { type CommandStartedEvent, type Db, type MongoClient, MongoNetworkError } from 'mongodb';
import { ProjectionRabbitWorker, type RabbitSettlementEvent, SourceTailPoller, type TapewormProjectionCommit } from '../src';
import { assertDurable, type Fixture, prepareFixture } from './deliveryIoFixture';
import { adaptChannel } from './realStackFixtures';
import { waitForSettlement } from './settlementWait';

const scenario = { joined: true, recording: true };
const maxBytes = 100_000;
const targets = (sequence: number) => sequence % 2 ? ['A', 'C'] : ['A', 'B'];

// An explicit poll below covers unpublished commits without racing the delivery trace.
class ManualTail extends SourceTailPoller {
  override start(): void {}
}

async function openConsumer(rabbit: ChannelModel, fixture: Fixture, loseAck = false) {
  const { definitions, manifest, transport, reader, sourceId, store } = fixture;
  const queue = manifest.queueId;
  const coordinator = createProjectionCommitCoordinator({ definitions, manifest, queueBindingId: queue,
    sourceOrder: transport, rangeReader: reader, store, maxCommits: 1, maxBytes });
  const tail = new ManualTail({ queueId: queue, sourceIds: [sourceId], transport, reader, coordinator, maxBytes,
    maxCommits: 1, maxPages: 4, intervalMs: 200, rabbitPayloadTrust: 'persisted-complete', onFailure: () => undefined });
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

async function assertCasConflicts(fixture: Fixture): Promise<void> {
  const scope = { queueBindingId: fixture.manifest.queueId, sourceId: fixture.sourceId };
  const advance = (expectedSequence: number | null, sequence: number) =>
    fixture.transport.advanceCoverage({ ...scope, expectedSequence, sequence });
  await assert.rejects(advance(2, 4), /must be contiguous/);
  await assert.rejects(advance(3, 4), /compare-and-advance conflict/);
  await assert.rejects(advance(null, 3), /compare-and-advance conflict/);
  assert.equal(await fixture.transport.loadCoveredThrough(scope.queueBindingId, scope.sourceId), 2);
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
  const warm = await persist(2);
  const probes = () => fixture.transportRows.find({ kind: 'source_probe' }).toArray();
  const before = await probes();
  const sourceCommands: string[] = [];
  const monitor = ({ databaseName, commandName, command }: CommandStartedEvent) => {
    if (databaseName === fixture.source.dbName && [command[commandName], command.collection].includes(fixture.source.collectionName)) {
      sourceCommands.push(commandName);
    }
  };
  client.on('commandStarted', monitor);
  try {
    await deliver(warm);
    assert.equal(sourceCommands.length, 0);
    assert.deepEqual(await probes(), before);
    await assertCasConflicts(fixture);
    const skipped = await persist(3);
    sourceCommands.length = 0;
    await deliver(await persist(4));
    assert(sourceCommands.includes('find'), 'Gap recovery did not use indexed source');
    assert.equal(await fixture.changes.countDocuments({ commitId: skipped.id, commitSequence: 3 }), 1);
    const unpublished = await persist(5);
    assert.equal(await active.tail.pollOnce(), 'caught_up');
    await assertDurable(fixture, scenario, unpublished, targets(5));
  } finally { client.off('commandStarted', monitor); }
}

async function checkRedelivery(rabbit: ChannelModel, publisher: ConfirmChannel, fixture: Fixture,
  persist: (sequence: number) => Promise<TapewormProjectionCommit>) {
  const queue = fixture.manifest.queueId;
  const uncertain = await openConsumer(rabbit, fixture, true);
  let commit: TapewormProjectionCommit;
  try {
    commit = await persist(6);
    const assertLost = loseCoverageReply(fixture, 6);
    await send(publisher, queue, commit);
    assert.equal((await uncertain.next()).kind, 'ack_uncertain');
    assertLost();
    await assertDurable(fixture, scenario, commit, targets(6));
  } finally { await uncertain.close(); }
  const rebound = await openConsumer(rabbit, fixture);
  try {
    assert.equal((await rebound.next()).kind, 'ack');
    assert.deepEqual(rebound.flags, [true]);
    await assertDurable(fixture, scenario, commit, targets(6));
    await fixture.approvals.updateOne({ _id: `joined_approval:${queue}` }, { $set: { approvedBy: 'changed', digest: `sha256:${'0'.repeat(64)}` } });
    await send(publisher, queue, await persist(7));
    const rejected = await rebound.next();
    assert.equal(rejected.kind, 'settlement_uncertain');
    assert.match(rejected.reason ?? '', /approval identity differs/);
    await assertDurable(fixture, scenario, commit, targets(6));
    assert.equal(await fixture.changes.countDocuments({ commitSequence: 7 }), 0);
  } finally { await rebound.close(); }
  await assert.rejects(openConsumer(rabbit, fixture), /approval identity differs/);
}

export async function checkRealTrustedRabbit(client: MongoClient, db: Db, rabbit: ChannelModel, publisher: ConfirmChannel, queue: string) {
  const fixture = await prepareFixture(db, client, queue, scenario);
  await fixture.store.initializeProjectionSourceCommitStore();
  const persist = async (sequence: number) => {
    const commit = fixture.makeCommit(sequence, targets(sequence));
    await fixture.source.insertOne(commit, { writeConcern: { w: 'majority' } });
    return commit;
  };
  const active = await openConsumer(rabbit, fixture);
  try { await checkDeliveries(client, fixture, publisher, active, persist); } finally { await active.close(); }
  await checkRedelivery(rabbit, publisher, fixture, persist);
  return { warmSourceCommands: 0, warmProbeChanged: false, covered: 6, recoveredGap: 3, polled: 5,
    coverageReconciled: true, brokerRedelivered: true, approvalChangeRejected: true };
}
