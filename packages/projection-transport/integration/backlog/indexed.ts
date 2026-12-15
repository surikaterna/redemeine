import { createProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import { connect } from 'amqplib';
import { MongoClient } from 'mongodb';
import { ProjectionRabbitWorker, type RabbitDelivery, SourceTailPoller } from '../../src';
import type { Fixture as IndexedFixture } from '../deliveryIoFixture';
import type { Fixture } from '../greenfield/fixture';
import { adaptChannel } from '../realStackFixtures';
import { plan, verify } from './indexedPlan';
import { type Meter, preload } from './measure';
import type { Direct } from './workload';

// As in deliveryIoBenchmark, keep real bootstrap and notification validation but no competing periodic tail.
class DeliveryOnlyTail extends SourceTailPoller {
  override start(): void {}
}

function timedCoordinator(
  coordinator: ReturnType<typeof createProjectionCommitCoordinator>,
  meter: Meter
): ReturnType<typeof createProjectionCommitCoordinator> {
  return !meter.matched
    ? coordinator
    : {
        processPolled: (commit) => coordinator.processPolled(commit),
        async process(commit) {
          meter.execution.begin(commit.commitId);
          try {
            return await coordinator.process(commit);
          } finally {
            meter.execution.finish(commit.commitId, commit.commitId);
          }
        }
      };
}

function workerFor(f: Fixture, indexed: IndexedFixture, meter: Meter) {
  const { definitions, manifest, transport, reader, store } = indexed;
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
    sourceIds: Object.keys(manifest.sourceStartAnchors),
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
    prefetch: meter.credit,
    retryBackoffMs: 100,
    coordinator: timedCoordinator(coordinator, meter),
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

type Workload = Awaited<ReturnType<typeof plan>>;
type Adapter = ReturnType<typeof adaptChannel>;

function instrument(f: Fixture, { indexed, commits }: Workload, meter: Meter, adapter: Adapter) {
  const { consume, ack } = adapter;
  let ready = 0;
  adapter.consume = async (name, handler, options) => {
    // Bootstrap must see only baseline history. Drain and cancel before publishing the timed batch.
    const receive = (message: RabbitDelivery | null) => {
      if (message) meter.receive(message, commits[message.fields.deliveryTag - 1]?.id);
      handler(message);
    };
    const batch = async (rows: typeof commits) => {
      await indexed.source.insertMany(
        rows.map((commit) => ({ ...commit })),
        { writeConcern: { w: 'majority' } }
      );
      ready += await preload(
        f,
        rows.map((commit) => ({ id: commit.id, body: Buffer.from(JSON.stringify(commit)) }))
      );
      return consume(name, receive, options);
    };
    const warm = await batch(commits.slice(0, meter.warmup));
    await meter.waitWarmup();
    await adapter.cancel(warm.consumerTag);
    return batch(commits.slice(meter.warmup));
  };
  adapter.ack = (message) => {
    const settlementCall = performance.now();
    ack(message);
    meter.acknowledge(message, settlementCall);
  };
  return () => ready;
}

async function drain(f: Fixture, workload: Workload, meter: Meter, adapter: Adapter) {
  const { indexed, lanes } = workload;
  const worker = workerFor(f, indexed, meter);
  const ready = instrument(f, workload, meter, adapter);
  try {
    await worker.start(adapter);
    await meter.wait();
  } finally {
    await worker.stop();
  }
  await verify(workload);
  return {
    shape: lanes.length === 1 ? 'hot' : 'disjoint',
    ready: ready(),
    warmupReady: meter.warmup,
    measuredReady: meter.count,
    sources: lanes.length,
    paddingBytes: 0,
    targets: lanes.length
  };
}

export async function indexedBacklog(f: Fixture, meter: Meter, disjoint: boolean, matched?: Direct) {
  const client = new MongoClient(f.options.mongoUri, { readConcern: { level: 'majority' }, monitorCommands: !!matched });
  if (matched) {
    const observers = meter.execution.observers(new Map(), meter.fail);
    client.on('commandStarted', observers.started!);
    client.on('commandSucceeded', observers.succeeded!);
    client.on('commandFailed', observers.failed!);
  }
  const connection = await connect(f.options.rabbitUrl);
  try {
    const indexed = await plan(client.db(f.db.databaseName), client, f.queue, meter.warmup + meter.count, disjoint, matched);
    const result = await drain(f, indexed, meter, adaptChannel(await connection.createChannel()));
    return matched ? { ...result, shape: matched, targets: disjoint ? 50 : 1 } : result;
  } finally {
    await Promise.all([client.close(), connection.close()]);
  }
}
