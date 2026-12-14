import assert from 'node:assert/strict';
import { createProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import { connect } from 'amqplib';
import { MongoClient } from 'mongodb';
import { ProjectionRabbitWorker, SourceTailPoller } from '../../src';
import { assertDurable, type Fixture as IndexedFixture, prepareFixture } from '../deliveryIoFixture';
import type { Fixture } from '../greenfield/fixture';
import { adaptChannel } from '../realStackFixtures';
import { type Meter, preload } from './measure';

// As in deliveryIoBenchmark, keep real bootstrap and notification validation but no competing periodic tail.
class DeliveryOnlyTail extends SourceTailPoller {
  override start(): void {}
}

const scenario = { joined: false, recording: false };

function workerFor(f: Fixture, indexed: IndexedFixture, meter: Meter) {
  const { definitions, manifest, transport, reader, store, sourceId } = indexed;
  const limits = { maxCommits: 1, maxBytes: f.options.maxMessageBytes };
  const coordinator = createProjectionCommitCoordinator({
    definitions,
    manifest,
    queueBindingId: f.queue,
    sourceOrder: transport,
    rangeReader: reader,
    store,
    ...limits
  });
  const sourceTail = new DeliveryOnlyTail({
    queueId: f.queue,
    sourceIds: [sourceId],
    transport,
    reader,
    coordinator,
    ...limits,
    maxPages: 1,
    intervalMs: 1000,
    rabbitPayloadTrust: 'indexed',
    onFailure: meter.fail
  });
  const { deadLetterExchange, deadLetterRoutingKey, maxMessageBytes } = f.options;
  return new ProjectionRabbitWorker({
    queue: f.queue,
    deadLetterExchange,
    deadLetterRoutingKey,
    maxMessageBytes,
    prefetch: 1,
    retryBackoffMs: 100,
    coordinator,
    sourceTail,
    initialize: () => transport.initialize(),
    scheduleRetry: async (_msg, reason) => {
      throw new Error(reason);
    },
    observeSettlement: ({ kind, reason }) => {
      if (kind !== 'ack') meter.fail(new Error(`${kind}: ${reason}`));
    },
    onConsumerCancelled: () => meter.fail(new Error('Consumer cancelled'))
  });
}

async function drain(f: Fixture, indexed: IndexedFixture, meter: Meter, adapter: ReturnType<typeof adaptChannel>) {
  const worker = workerFor(f, indexed, meter);
  const commits = Array.from({ length: meter.warmup + meter.count }, (_, i) => indexed.makeCommit(i + 1, []));
  const { consume, ack } = adapter;
  let received = 0;
  let ready = 0;
  adapter.consume = async (name, handler, options) => {
    // Install source after bootstrap so the tail cannot consume our backlog before Rabbit.
    await indexed.source.insertMany(
      commits.map((commit) => ({ ...commit })),
      { writeConcern: { w: 'majority' } }
    );
    ready = await preload(
      f,
      commits.map((commit) => ({ id: commit.id, body: Buffer.from(JSON.stringify(commit)) }))
    );
    return consume(
      name,
      (message) => {
        received = performance.now();
        handler(message);
      },
      options
    );
  };
  adapter.ack = (message) => {
    const settlementCall = performance.now();
    ack(message);
    const { deliveryTag, redelivered } = message.fields;
    if (message.properties.messageId !== commits[deliveryTag - 1]?.id) meter.fail(new Error('Unexpected ACK order'));
    meter.observe({ received, settlementCall, redelivered, bodyBytes: message.content.length, event: { kind: 'ack', deliveryTag } });
  };
  try {
    await worker.start(adapter);
    await meter.wait();
  } finally {
    await worker.stop();
  }
  await assertDurable(indexed, scenario, commits[commits.length - 1]!, []);
  assert.equal(await indexed.changes.countDocuments(), 0);
  return { shape: 'hot', ready, sources: 1, paddingBytes: 0, targets: 1 };
}

export async function indexedHot(f: Fixture, meter: Meter) {
  const client = new MongoClient(f.options.mongoUri, { readConcern: { level: 'majority' } });
  const connection = await connect(f.options.rabbitUrl);
  try {
    const indexed = await prepareFixture(client.db(f.db.databaseName), client, f.queue, scenario);
    return await drain(f, indexed, meter, adaptChannel(await connection.createChannel()));
  } finally {
    await Promise.all([client.close(), connection.close()]);
  }
}
