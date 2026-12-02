import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import { type ConfirmChannel, connect } from 'amqplib';
import { type Db, MongoClient } from 'mongodb';
import { ProjectionRabbitWorker, SourceTailPoller, type TapewormProjectionCommit } from '../src';
import { assertDurable, type Fixture, prepareFixture } from './deliveryIoFixture';
import { checkCommands, type DeliveryScenario, DeliveryTrace, instrumentFixture, type Sample, summarizeSamples } from './deliveryIoTrace';
import { adaptChannel } from './realStackFixtures';
import { waitForSettlement } from './settlementWait';

const maxBytes = 100_000;

// Keep real bootstrap, health and notification validation; only disable the periodic timer.
class DeliveryOnlyTail extends SourceTailPoller {
  override start(): void {}
}

function workerFor(fixture: Fixture, scenario: DeliveryScenario, trace: DeliveryTrace, reportFailure: (error: Error) => void) {
  const { definitions, manifest, transport, reader, store, sourceId } = fixture;
  const queue = manifest.queueId;
  const coordinator = createProjectionCommitCoordinator({
    definitions,
    manifest,
    queueBindingId: queue,
    sourceOrder: transport,
    rangeReader: reader,
    store,
    maxCommits: 1,
    maxBytes
  });
  const sourceTail = new DeliveryOnlyTail({
    queueId: queue,
    sourceIds: [sourceId],
    transport,
    reader,
    coordinator,
    maxCommits: 1,
    maxBytes,
    maxPages: 1,
    intervalMs: 1_000,
    ...(scenario.mode === 'indexed' ? ({ rabbitPayloadTrust: 'indexed' } as const) : {}),
    onFailure: reportFailure
  });
  sourceTail.resolveNotification = trace.wrap('notification', sourceTail.resolveNotification.bind(sourceTail));
  return new ProjectionRabbitWorker({
    queue,
    deadLetterExchange: `${queue}.dlx`,
    deadLetterRoutingKey: 'failed',
    prefetch: 1,
    maxMessageBytes: maxBytes,
    retryBackoffMs: 100,
    coordinator,
    sourceTail,
    initialize: () => transport.initialize(),
    scheduleRetry: async (_msg, reason) => {
      throw new Error(`Unexpected delivery retry: ${reason}`);
    },
    observeSettlement: ({ kind, reason }) => {
      if (kind !== 'ack') reportFailure(new Error(`${kind}: ${reason ?? 'unknown failure'}`));
    },
    onConsumerCancelled: () => reportFailure(new Error('Broker cancelled the consumer'))
  });
}

function instrumentChannel(channel: ConfirmChannel, queue: string, trace: DeliveryTrace) {
  const adapter = adaptChannel(channel);
  const { consume, ack } = adapter;
  let pending: { commitId: string; started: boolean; done(sample: ReturnType<DeliveryTrace['ackCall']>): void; fail(error: Error): void } | undefined;
  adapter.consume = (name, handler, options) =>
    consume(
      name,
      (message) => {
        if (message) {
          assert(
            pending && !pending.started && message.properties.messageId === pending.commitId && !message.fields.redelivered,
            'Expected exactly one fresh delivery of the pending commit'
          );
          pending.started = true;
          trace.receive();
        }
        handler(message);
      },
      options
    );
  adapter.ack = (message) => {
    assert(pending?.started && message.properties.messageId === pending.commitId, 'ACK did not settle the pending delivery');
    const sample = trace.ackCall();
    ack(message);
    pending.done(sample);
  };
  return {
    adapter,
    fail: (error: Error) => pending?.fail(error),
    async publish(commit: TapewormProjectionCommit): Promise<Sample> {
      assert(!pending);
      const body = Buffer.from(JSON.stringify(commit));
      const received = new Promise<ReturnType<DeliveryTrace['ackCall']>>((done, fail) => {
        pending = { commitId: commit.id, started: false, done, fail };
      });
      try {
        assert(channel.sendToQueue(queue, body, { persistent: true, messageId: commit.id }), 'Rabbit publish hit backpressure');
        const [sample] = await Promise.all([
          received,
          waitForSettlement(
            received.then(() => undefined),
            10_000
          ),
          channel.waitForConfirms()
        ]);
        return { sequence: commit.commitSequence, ms: sample.ms, rabbitBodyBytes: body.length, commands: sample.evidence() };
      } finally {
        pending = undefined;
      }
    }
  };
}

async function collect(fixture: Fixture, scenario: DeliveryScenario, publisher: ReturnType<typeof instrumentChannel>, db: Db, warmups: number, count: number) {
  const samples: Sample[] = [];
  let sequence = 0;
  const loadProbes = () => fixture.transportRows.find({ kind: 'source_probe' }).sort({ _id: 1 }).toArray();
  const initialProbes = scenario.mode === 'default' ? await loadProbes() : undefined;
  const send = async (targets: string[]) => {
    const commit = fixture.makeCommit(++sequence, targets);
    await fixture.source.insertOne(commit, { writeConcern: { w: 'majority' } });
    const sample = await publisher.publish(commit);
    checkCommands(sample.commands, db.databaseName, scenario);
    if (initialProbes) assert.deepEqual(await loadProbes(), initialProbes, 'Default delivery mutated source probes');
    await assertDurable(fixture, scenario, commit, targets);
    return sample;
  };
  for (let i = 0; i < warmups + count; i++) {
    if (scenario.joined && sequence !== 0) await send(['A', 'B']);
    const sample = await send(scenario.joined ? ['A', 'C'] : []);
    if (i >= warmups) samples.push(sample);
  }
  assert.equal(await fixture.changes.countDocuments(), scenario.recording ? sequence : 0);
  return { ...scenario, warmups, summary: summarizeSamples(samples, db.databaseName), samples };
}

async function runScenario(client: MongoClient, channel: ConfirmChannel, scenario: DeliveryScenario, warmups: number, count: number) {
  const db = client.db(`delivery_io_${randomUUID().replaceAll('-', '')}`);
  const queue = db.databaseName;
  await channel.assertExchange(`${queue}.dlx`, 'direct', { durable: true });
  await channel.assertQueue(queue, { durable: true, deadLetterExchange: `${queue}.dlx`, deadLetterRoutingKey: 'failed' });
  const fixture = await prepareFixture(db, client, queue, scenario);
  await fixture.store.initializeProjectionSourceCommitStore();
  const trace = new DeliveryTrace(client);
  const publisher = instrumentChannel(channel, queue, trace);
  const worker = workerFor(fixture, scenario, trace, publisher.fail);
  instrumentFixture(trace, fixture);
  try {
    await worker.start(publisher.adapter);
    assert.equal(await fixture.transport.loadCoveredThrough(queue, fixture.sourceId), null, 'Bootstrap advanced coverage');
    return await collect(fixture, scenario, publisher, db, warmups, count);
  } finally {
    trace.close();
    await worker.stop();
  }
}

function positiveInt(value: string) {
  const parsed = Number(value);
  assert(Number.isSafeInteger(parsed) && parsed > 0, 'Samples and warmups must be positive integers');
  return parsed;
}

function settings() {
  const [sampleArg = '100', warmupArg = '10', ...extra] = process.argv.slice(2);
  assert(!extra.length, 'Usage: deliveryIoBenchmark.ts [samples] [warmups]');
  const {
    REDEMEINE_DELIVERY_MONGO_URI: mongoUri,
    REDEMEINE_DELIVERY_RABBIT_URI: rabbitUri,
    REDEMEINE_DELIVERY_GIT_SHA: revision,
    REDEMEINE_DELIVERY_MONGO_IMAGE: mongoImage,
    REDEMEINE_DELIVERY_RABBIT_IMAGE: rabbitImage
  } = process.env;
  assert(mongoUri && rabbitUri && revision && mongoImage && rabbitImage, 'Use run-delivery-io-benchmark.sh to launch an isolated stack');
  return { mongoUri, rabbitUri, count: positiveInt(sampleArg), warmups: positiveInt(warmupArg), provenance: { revision, mongoImage, rabbitImage } };
}

function* benchmarkScenarios(): Generator<DeliveryScenario> {
  for (const [mode, joined] of [
    ['default', false],
    ['default', true],
    ['indexed', false],
    ['indexed', true]
  ] as const) {
    for (const recording of [false, true]) yield { mode, joined, recording };
  }
}

async function main() {
  const { mongoUri, rabbitUri, count, warmups, provenance } = settings();
  const client = new MongoClient(mongoUri, { monitorCommands: true, serverSelectionTimeoutMS: 5_000 });
  const rabbit = await connect(rabbitUri);
  try {
    const admin = client.db('admin');
    const hello = await admin.command({ hello: 1 });
    assert(hello.isWritablePrimary && hello.setName, 'A writable real Mongo replica set is required');
    const { version: mongo } = await admin.command({ buildInfo: 1 });
    const channel = await rabbit.createConfirmChannel();
    const scenarios = [];
    for (const scenario of benchmarkScenarios()) {
      scenarios.push(await runScenario(client, channel, scenario, warmups, count));
    }
    await channel.close();
    console.log(
      JSON.stringify(
        {
          schemaVersion: 2,
          ...provenance,
          node: process.version,
          mongo,
          rabbit: rabbit.connection.serverProperties.version,
          scenarios
        },
        null,
        2
      )
    );
  } finally {
    await Promise.all([rabbit.close(), client.close()]);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
