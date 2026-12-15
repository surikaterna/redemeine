import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProjectionSourceCommit } from '@redemeine/projection-runtime-core';
import { type Channel, connect } from 'amqplib';
import {
  adaptLeanRabbitChannel,
  type LeanProjectionDispatchOutcome,
  type LeanProjectionRabbitWorkerOptions,
  LeanProjectionRabbitWorker,
  type RabbitSettlementEvent
} from '../src';

const sourceId = randomUUID();
const partitionId = 'orders';
const confirmed = async () => true;
const completed = { status: 'completed' } as const;
const unsettled = { status: 'unresolved', reason: 'original attempt can still publish' } as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

async function until<T>(check: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const result = await check();
    if (result !== undefined) return result;
    await delay(20);
  }
  throw new Error('Timed out waiting for Rabbit evidence.');
}

function fixture(admin: Channel, queue: string) {
  const dlx = `${queue}.dlx`;
  const dead = `${queue}.dead`;
  const settlements: RabbitSettlementEvent[] = [];
  const makeWorker = (process: (commit: ProjectionSourceCommit) => Promise<LeanProjectionDispatchOutcome>) => {
    const options: LeanProjectionRabbitWorkerOptions = {
      queue, partitionId, deadLetterExchange: dlx, deadLetterRoutingKey: dead, maxMessageBytes: 2048,
      maxAttempts: 2, retryBackoffMs: 5, coordinator: { process },
      observeSettlement: (event) => { settlements.push(event); }
    };
    return new LeanProjectionRabbitWorker(options);
  };
  const publish = (commitSequence: number, partition = partitionId, id = randomUUID()) => {
    admin.sendToQueue(queue, Buffer.from(JSON.stringify({
      partitionId: partition, streamId: sourceId, id, commitSequence,
      events: [{
        id: randomUUID(), aggregateType: 'Order', aggregateId: '42', type: 'Updated',
        version: commitSequence, payload: {}, timestamp: new Date().toISOString()
      }]
    })), { messageId: id });
  };
  const clear = async () => {
    await admin.deleteQueue(queue);
    await admin.deleteQueue(dead);
    await admin.deleteExchange(dlx);
  };
  return { dlx, dead, queue, makeWorker, settlements, publish, clear };
}

type Fixture = ReturnType<typeof fixture>;
type NewChannel = () => Promise<Channel>;

async function partialAndMalformed(admin: Channel, newChannel: NewChannel, f: Fixture): Promise<void> {
  const gate = deferred<void>();
  const turns: number[] = [];
  const visits: string[] = [];
  let first = true;
  const worker = f.makeWorker(async ({ commitSequence }) => {
    turns.push(commitSequence);
    if (commitSequence === 0 && first) {
      first = false;
      visits.push('P applied');
      await gate.promise;
      return { status: 'retryable', reason: 'Q failed before its write' };
    }
    if (commitSequence === 0) visits.push('P skipped', 'Q applied');
    return completed;
  });
  await worker.resume(confirmed);
  await worker.start(adaptLeanRabbitChannel(await newChannel()));
  await admin.assertQueue(f.dead);
  await admin.bindQueue(f.dead, f.dlx, f.dead);
  f.publish(0);
  f.publish(9);
  f.publish(10, 'another-partition');
  try {
    await until(() => turns.length === 1 ? true : undefined);
    assert.equal((await admin.checkQueue(f.queue)).messageCount, 2);
    assert.deepEqual(f.settlements, []);
  } finally { gate.resolve(); }
  await until(() => f.settlements.length === 3 ? true : undefined);
  assert.deepEqual(turns, [0, 0, 9]);
  assert.deepEqual(visits, ['P applied', 'P skipped', 'Q applied']);
  assert.deepEqual(f.settlements.map(({ kind }) => kind), ['ack', 'ack', 'permanent']);
  const rejected = await until(async () => (await admin.get(f.dead, { noAck: true })) || undefined);
  assert.equal(JSON.parse(rejected.content.toString()).partitionId, 'another-partition');
  await worker.stop();
  assert.equal(await admin.get(f.queue, { noAck: true }), false);
}

async function unresolvedAndRedelivery(newChannel: NewChannel, f: Fixture): Promise<void> {
  const gate = deferred<LeanProjectionDispatchOutcome>();
  const turns: number[] = [];
  let originalPublished = false;
  let applies = 0;
  const worker = f.makeWorker(async ({ commitSequence }) => {
    turns.push(commitSequence);
    if (turns.length === 1) return gate.promise;
    if (commitSequence === 0 && !originalPublished) applies += 1;
    return completed;
  });
  await worker.resume(confirmed);
  await worker.start(adaptLeanRabbitChannel(await newChannel()));
  f.publish(0);
  f.publish(1);
  await until(() => turns.length === 1 ? true : undefined);
  const stopping = worker.stop();
  gate.resolve(unsettled);
  await stopping;
  assert.equal(worker.paused?.kind, 'unresolved');
  assert.deepEqual(f.settlements, []);
  const channel = adaptLeanRabbitChannel(await newChannel());
  await assert.rejects(worker.start(channel), /unresolved/);
  await assert.rejects(worker.resume(async () => originalPublished), /not established/);
  originalPublished = true;
  applies += 1;
  await worker.resume(async () => originalPublished);
  const redelivered: boolean[] = [];
  await worker.start({
    ...channel,
    consume: (queue, handler, options) => channel.consume(queue, (message) => {
      if (message) redelivered.push(message.fields.redelivered);
      handler(message);
    }, options)
  });
  await until(() => f.settlements.length === 2 ? true : undefined);
  assert.deepEqual(turns, [0, 0, 1]);
  assert.deepEqual(redelivered, [true, false]);
  assert.deepEqual(f.settlements.map(({ kind }) => kind), ['ack', 'ack']);
  assert.equal(applies, 1);
  await worker.stop();
}

async function lostAckAndRedelivery(newChannel: NewChannel, f: Fixture): Promise<void> {
  let marker: number | undefined;
  let applications = 0;
  const dispatched: string[] = [];
  const makeOwner = () => f.makeWorker(async ({ commitId, commitSequence }) => {
    dispatched.push(commitId);
    if (marker === undefined || marker < commitSequence) {
      marker = commitSequence;
      applications += 1;
    }
    return completed;
  });
  const first = makeOwner();
  await first.resume(confirmed);
  const channel = adaptLeanRabbitChannel(await newChannel());
  await first.start({ ...channel, ack: () => { throw new Error('injected loss before ACK reached broker'); } });
  const id = randomUUID();
  f.publish(0, partitionId, id);
  await until(() => f.settlements[0]);
  assert.deepEqual(f.settlements.map(({ kind }) => kind), ['ack_uncertain']);
  await first.stop();
  const second = makeOwner();
  const next = adaptLeanRabbitChannel(await newChannel());
  await assert.rejects(second.start(next), /ownership_unconfirmed/);
  await second.resume(async () => first.paused?.kind === 'settlement_uncertain' && marker === 0);
  await second.start(next);
  await until(() => f.settlements[1]);
  assert.deepEqual(dispatched, [id, id]);
  assert.equal(applications, 1);
  assert.deepEqual(f.settlements.map(({ kind }) => kind), ['ack_uncertain', 'ack']);
  await second.stop();
}

async function main(): Promise<void> {
  const rabbitUrl = process.env.RABBIT_URL;
  if (!rabbitUrl) throw new Error('RABBIT_URL is required.');
  const connection = await connect(rabbitUrl);
  try {
    const admin = await connection.createChannel();
    const first = fixture(admin, `lean-${randomUUID()}`);
    const second = fixture(admin, `lean-${randomUUID()}`);
    const third = fixture(admin, `lean-${randomUUID()}`);
    try {
      await partialAndMalformed(admin, () => connection.createChannel(), first);
      await unresolvedAndRedelivery(() => connection.createChannel(), second);
      await lostAckAndRedelivery(() => connection.createChannel(), third);
    } finally { await Promise.all([first.clear(), second.clear(), third.clear()]); }
  } finally { await connection.close(); }
  console.log('Lean Rabbit: prefetch/drain, partial retry, sparse admission, DLX, fail-stop, and lost ACK requeue verified; no source or Mongo.');
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
