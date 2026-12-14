import assert from 'node:assert/strict';
import type { ProjectionCompleteCommitRangeReader } from '@redemeine/projection-runtime-core';
import { connect } from 'amqplib';
import { LeanAmqpSession } from '../../src/leanAmqpSession';
import type { LeanProjectionRabbitChannel, LeanRabbitDeliveryTiming } from '../../src/leanRabbitContracts';
import { LeanProjectionRabbitWorker } from '../../src/leanRabbitWorker';
import { decodeTapewormProjectionCommit } from '../../src/tapewormDecoder';
import { ingress, preload } from '../backlog/measure';
import { awaitEvidence, type Fixture, ORDER_SOURCE, wire } from '../greenfield/fixture';

function fullBody(sequence: number) {
  const { id, body } = wire(sequence, 'bump');
  return { id, body: Buffer.concat([body, Buffer.alloc(65536 - body.length, 32)]) };
}

function reader(f: Fixture, scenario: string, second: ReturnType<typeof fullBody>): ProjectionCompleteCommitRangeReader {
  return {
    capability: { completeCommitBoundaries: true, unslicedCommitEvents: true },
    async readCompleteRange() {
      assert.equal(scenario, 'recover');
      assert.equal((await f.rabbit.checkQueue(f.queue)).consumerCount, 0);
      const decoded = decodeTapewormProjectionCommit(JSON.parse(second.body.toString()), second.id);
      assert.equal(decoded.status, 'valid');
      const encodedByteLength = second.body.length;
      return {
        status: 'complete',
        commits: [{ commit: decoded.commit, encodedByteLength }],
        continuationAfterSequence: 2,
        hasMore: false,
        encodedByteLength
      };
    }
  };
}

function harness(f: Fixture, credit: number, scenario: string, second: ReturnType<typeof fullBody>) {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  const gate = { resolve, promise };
  const visits: number[] = [];
  const timings: LeanRabbitDeliveryTiming[] = [];
  let cancelled = false;
  const worker = new LeanProjectionRabbitWorker({
    ...f.options,
    ...ingress(credit),
    maxMessageBytes: 65536,
    recoveryReader: reader(f, scenario, second),
    maxAttempts: scenario === 'retry' ? 2 : 1,
    retryBackoffMs: 5,
    observeDeliveryTiming: (t) => {
      timings.push(t);
    },
    onConsumerCancelled: () => {
      cancelled = true;
    },
    coordinator: {
      async process(commit) {
        visits.push(commit.commitSequence);
        if (visits.length === 1) {
          await gate.promise;
          if (scenario === 'pause' || scenario === 'retry') return { status: 'retryable', reason: 'held head' };
        }
        return { status: 'completed' };
      }
    }
  });
  return { worker, visits, timings, gate, cancelled: () => cancelled };
}

async function recover(f: Fixture, h: ReturnType<typeof harness>, reopen: () => Promise<LeanProjectionRabbitChannel>, ids: string[]) {
  const { worker, gate, visits, timings } = h;
  const offline = worker.recover({ sourceId: ORDER_SOURCE, afterSequence: 1, throughSequence: 2, maxCommits: 1, maxBytes: 65536 });
  gate.resolve();
  await offline;
  assert.deepEqual(visits, [1, 2]);
  assert.deepEqual(
    timings.map((t) => t.messageId),
    [ids[0]]
  );
  assert.equal((await f.rabbit.checkQueue(f.queue)).messageCount, ids.length - 1);
  assert.equal(worker.paused?.kind, 'recovery');
  await worker.resume(async () => true);
  await worker.start(await reopen());
  await awaitEvidence(() => timings.length === ids.length || undefined, 'post-recovery replay');
  await worker.stop();
  assert.deepEqual(visits, [1, 2, ...ids.slice(1).map((_, i) => i + 2)]);
  assert.deepEqual(
    timings.map((t) => t.messageId),
    ids
  );
  assert(timings.every((t) => t.event.kind === 'ack'));
}

async function fill(channel: LeanProjectionRabbitChannel, f: Fixture, h: ReturnType<typeof harness>, credit: number) {
  let received = 0;
  await h.worker.resume(async () => true);
  await h.worker.start({
    ...channel,
    consume: (queue, handler, options) =>
      channel.consume(
        queue,
        (message) => {
          if (message) received++;
          handler(message);
        },
        options
      )
  });
  await awaitEvidence(() => (received === credit && h.visits.length > 0) || undefined, 'full raw ingress');
  const depth = await f.rabbit.checkQueue(f.queue);
  assert.equal(depth.messageCount, 1);
  assert.equal(depth.consumerCount, 1);
  assert.deepEqual(h.visits, [1]);
  assert.equal(h.timings.length, 0);
  return process.memoryUsage();
}

async function finish(f: Fixture, h: ReturnType<typeof harness>, reopen: () => Promise<LeanProjectionRabbitChannel>, scenario: string, ids: string[]) {
  const { worker, gate, visits, timings } = h;
  if (scenario === 'recover') return recover(f, h, reopen, ids);
  if (scenario === 'cancel') {
    // Queue deletion sends a real basic.cancel; no continuity/requeue claim for destroyed queues.
    await f.rabbit.deleteQueue(f.queue);
    await awaitEvidence(() => h.cancelled() || undefined, 'broker cancellation');
    gate.resolve();
    await worker.stop();
    assert.deepEqual(visits, [1]);
    return;
  }
  gate.resolve();
  if (scenario === 'pause') {
    await awaitEvidence(() => worker.paused?.kind === 'retry_exhausted' || undefined, 'exhaustion');
    await worker.stop();
    assert.deepEqual(visits, [1]);
    assert.equal((await f.rabbit.checkQueue(f.queue)).messageCount, ids.length);
    await worker.resume(async () => true);
    await worker.start(await reopen());
  }
  await awaitEvidence(() => timings.length === ids.length || undefined, 'ordered drain');
  await worker.stop();
  assert.deepEqual(visits, [1, ...ids.map((_, i) => i + 1)]);
  assert.deepEqual(
    timings.map((t) => t.messageId),
    ids
  );
  assert.deepEqual(
    timings.map((t) => t.redelivered),
    ids.map((_, i) => scenario === 'pause' && i < ids.length - 1)
  );
  assert(timings.every((t, i) => t.event.kind === 'ack' && t.event.deliveryTag === i + 1));
}

export async function heldHead(f: Fixture, credit: number, scenario: string) {
  const messages = Array.from({ length: credit + 1 }, (_, i) => fullBody(i + 1));
  await preload(f, messages);
  const h = harness(f, credit, scenario, messages[1]!);
  let session = new LeanAmqpSession(await connect(f.options.rabbitUrl), undefined);
  const reopen = async () => {
    await session.close();
    session = new LeanAmqpSession(await connect(f.options.rabbitUrl), undefined);
    return session.openChannel();
  };
  try {
    const memory = await fill(await session.openChannel(), f, h, credit);
    await finish(
      f,
      h,
      reopen,
      scenario,
      messages.map(({ id }) => id)
    );
    const peakRawBytes = h.timings[0]?.peakRawBytes;
    if (scenario !== 'pause') assert.equal(peakRawBytes, credit * 65536);
    return { memory, peakRawBytes, visits: h.visits.length };
  } finally {
    h.gate.resolve();
    await h.worker.stop();
    await session.close();
  }
}
