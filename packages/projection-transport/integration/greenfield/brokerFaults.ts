import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { ChannelModel } from 'amqplib';
import type { MongoClient } from 'mongodb';
import { adaptLeanRabbitChannel, LeanProjectionRabbitWorker } from '../../src';
import type { GreenfieldProjectionService } from '../../src/greenfield';
import { waitForSettlement } from '../settlementWait';
import { awaitEvidence, count, definition, type Fixture, marker, type Mode, ORDER, viewRows, wire } from './fixture';
import { gates, receive } from './gates';
import { rabbitAckProxy, rabbitStartup } from './rabbitAckProxy';
import { requireCommands } from './trace';

export async function throwingAck(f: Fixture, rabbit: ChannelModel) {
  const original = wire(0, 'bump');
  const dispatched: string[] = [];
  const owner = () =>
    new LeanProjectionRabbitWorker({
      ...f.options,
      coordinator: {
        async process({ commitId }) {
          dispatched.push(commitId);
          return { status: 'completed' };
        }
      }
    });
  const first = owner();
  await first.resume(async () => true);
  const channel = await rabbit.createChannel();
  channel.ack = () => {
    throw new Error('injected loss before ACK reached broker');
  };
  await first.start(adaptLeanRabbitChannel(channel));
  await f.publish(original);
  const failed = await awaitEvidence(() => f.trace.settled.shift(), 'throwing ACK');
  assert.equal(failed.event.kind, 'ack_uncertain');
  const listener = new AbortController();
  const closed = once(channel, 'close', { signal: listener.signal });
  const stopped = Promise.all([closed, first.stop()]).then(() => undefined);
  await waitForSettlement(stopped, 5000).finally(() => listener.abort());
  assert.equal(first.paused?.kind, 'settlement_uncertain');
  assert.deepEqual(dispatched, [original.id]);

  const successor = owner();
  const next = adaptLeanRabbitChannel(await rabbit.createChannel());
  await assert.rejects(successor.start(next), /ownership_unconfirmed/);
  await successor.resume(async () => true);
  await successor.start(next);
  const replay = await awaitEvidence(() => f.trace.settled.shift(), 'successor after throwing ACK');
  await waitForSettlement(successor.stop(), 5000);
  assert.equal(replay.event.kind, 'ack');
  assert.equal(replay.timing.redelivered, true);
  assert.deepEqual(dispatched, [original.id, original.id]);
  assert.deepEqual(f.trace.settled, []);
  assert.equal((await f.rabbit.checkQueue(f.queue)).messageCount, 0);
}

export async function lostAck(f: Fixture, mode: Mode) {
  const registration = definition(mode, 'direct');
  await viewRows(f.db, registration, ORDER.aggregateId);
  const proxy = await rabbitAckProxy(f.options.rabbitUrl);
  try {
    const service = await f.open([registration], { rabbitUrl: proxy.url });
    await service.start();
    assert.deepEqual(proxy.methods, rabbitStartup);
    const original = wire(0, 'bump');
    await f.publish(original);
    await awaitEvidence(() => (proxy.dropped ? true : undefined), 'real basic.ack dropped');
    assert.deepEqual(proxy.methods.slice(8), ['60.80']);
    const first = f.trace.settled.shift()!;
    assert.equal(first.event.kind, 'ack'); // Client ACK call does not confirm broker acceptance.
    requireCommands(f.trace.sample(f.db.databaseName, first.timing), gates(mode).firstDirect);
    assert.equal(await marker(f.db, registration, ORDER.aggregateId), 0);
    await service.stop();
    await service.start();
    const replay = await awaitEvidence(() => f.trace.settled.shift(), 'broker redelivery after lost ACK');
    assert(replay.timing.redelivered);
    assert.equal(replay.timing.messageId, original.id);
    assert.equal(replay.event.kind, 'ack');
    requireCommands(f.trace.sample(f.db.databaseName, replay.timing), gates(mode).duplicate);
    assert.equal(await count(f.db, registration), 1);
    if (mode[1]) assert.equal(await f.db.collection('changes').countDocuments({}), 1);
    await f.publish(wire(1, 'bump'));
    const next = await awaitEvidence(() => f.trace.settled.shift(), 'fresh delivery after lost ACK replay');
    assert(!next.timing.redelivered);
    assert.equal(next.event.kind, 'ack');
    requireCommands(f.trace.sample(f.db.databaseName, next.timing), gates(mode).direct);
    assert.equal(await count(f.db, registration), 2);
    assert.equal(await marker(f.db, registration, ORDER.aggregateId), 1);
    if (mode[1]) assert.equal(await f.db.collection('changes').countDocuments({}), 2);
    await service.shutdown();
    assert.equal((await f.rabbit.checkQueue(f.queue)).messageCount, 0);
    await f.mark(false);
  } finally {
    await proxy.close();
  }
}

export function failCommand(client: MongoClient, mode: string | Record<string, number>, data?: Record<string, unknown>) {
  return client.db('admin').command({ configureFailPoint: 'failCommand', mode, ...(data && { data }) });
}

export async function partialDefinitions(f: Fixture, control: MongoClient) {
  const mode = ['in_document', false] as const;
  const p = definition(mode, 'direct', 'viewsP');
  const q = definition(mode, 'direct', 'viewsQ');
  await viewRows(f.db, p, ORDER.aggregateId);
  await viewRows(f.db, q, ORDER.aggregateId);
  const mongoUri = `${f.options.mongoUri}&appName=greenfield-partial`;
  const service = await f.open([p, q], { mongoUri });
  await service.start();
  const message = wire(0, 'bump');
  await failCommand(control, 'alwaysOn', { appName: 'greenfield-partial', namespace: `${f.db.databaseName}.viewsQ`, failCommands: ['find'], errorCode: 2 });
  try {
    await f.publish(message);
    await awaitEvidence(() => service.paused, 'definitive Q read failure');
    assert.equal(
      service.paused?.kind,
      'retry_exhausted',
      JSON.stringify({
        pause: service.paused,
        commands: [...f.trace.commands.values()].map(({ start }) => [start.commandName, start.command[start.commandName]])
      })
    );
    assert.equal(f.trace.settled.length, 0);
    assert.equal(await count(f.db, p), 1);
    assert.equal(await count(f.db, q), 0);
    assert.deepEqual(
      f.trace.drain().map(({ start }) => start.command[start.commandName]),
      ['viewsP', 'viewsP', 'viewsQ']
    );
    await service.shutdown();
  } finally {
    await failCommand(control, 'off');
  }
  await f.mark(false, true);
  assert.deepEqual(
    f.trace.drain().map(({ start }) => start.commandName),
    ['endSessions']
  );
  const successor = await f.open([p, q]);
  assert.equal(successor.paused?.kind, 'retry_exhausted');
  await assert.rejects(successor.start(), /resolve/);
  await successor.resumeDelivery();
  await successor.start();
  const redelivery = await awaitEvidence(() => f.trace.settled.shift(), 'partial-definition redelivery');
  assert.equal(redelivery.event.kind, 'ack');
  assert(redelivery.timing.redelivered);
  requireCommands(f.trace.sample(f.db.databaseName, redelivery.timing), [
    'viewsP.find:view=1/0',
    'viewsQ.find:view=1/0',
    'viewsQ.update:inline-marker=1,view=1/1'
  ]);
  assert.equal(await count(f.db, p), 1);
  assert.equal(await count(f.db, q), 1);
  await successor.shutdown();
  await f.mark(false);
}

export async function drainOwnership(f: Fixture, control: MongoClient) {
  const mode = ['in_document', false] as const;
  const registration = definition(mode, 'direct');
  await viewRows(f.db, registration, ORDER.aggregateId);
  const service = await f.open([registration], { mongoUri: `${f.options.mongoUri}&appName=greenfield-drain` });
  await service.start();
  await failCommand(control, { times: 1 }, { appName: 'greenfield-drain', failCommands: ['find'], blockConnection: true, blockTimeMS: 800 });
  try {
    await f.publish(wire(0, 'bump'));
    await awaitEvidence(() => (f.trace.commands.size ? true : undefined), 'first admitted turn');
    await f.publish(wire(1, 'bump'));
    assert.equal((await f.rabbit.checkQueue(f.queue)).messageCount, 1);
    const shutdown = service.shutdown();
    await assert.rejects(f.open([registration]), /owner active or unclean/);
    await assertNoControl(service);
    assert.equal(f.trace.settled.length, 0);
    await shutdown;
  } finally {
    await failCommand(control, 'off');
  }
  assert.deepEqual(
    f.trace.settled.map(({ event }) => event.kind),
    ['ack']
  );
  assert.equal(await count(f.db, registration), 1);
  assert.equal((await f.rabbit.checkQueue(f.queue)).messageCount, 1);
  await f.mark(false);
  f.trace.settled.length = 0;
  f.trace.drain();
  const next = await f.open([registration]);
  // The actual queued delivery has never been admitted. A second publish isn't needed.
  await next.start();
  const settlement = await awaitEvidence(() => f.trace.settled.shift(), 'safe handoff after positive drain');
  assert.equal(settlement.event.kind, 'ack');
  requireCommands(f.trace.sample(f.db.databaseName, settlement.timing), gates(mode).direct);
  assert.equal(await count(f.db, registration), 2);
  await next.shutdown();
}

async function assertNoControl(service: GreenfieldProjectionService) {
  await assert.rejects(service.resolvePendingCommit(), /busy or shutting down/);
  await assert.rejects(service.start(), /busy or shutting down/);
  await assert.rejects(
    service.recover({ sourceId: 'irrelevant', afterSequence: null, throughSequence: 0, maxCommits: 1, maxBytes: 100 }),
    /busy or shutting down/
  );
}

function padded(event: string, bytes: number) {
  const message = wire(0, event);
  message.body = Buffer.concat([message.body, Buffer.alloc(bytes - message.body.length, 0x20)]);
  return message;
}

async function boundary(f: Fixture, service: GreenfieldProjectionService, message: ReturnType<typeof wire>, reject: boolean) {
  await f.publish(message);
  const { event, timing } = await awaitEvidence(() => f.trace.settled.shift(), 'startup settlement');
  assert.equal(event.kind, reject ? 'permanent' : 'ack');
  assert.equal(timing.messageId, message.id);
  assert.equal(timing.bodyBytes, message.body.length);
  assert.equal(timing.redelivered, false);
  if (reject) {
    const dead = await awaitEvidence(async () => (await f.rabbit.get(f.dead, { noAck: true })) || undefined, 'actual Rabbit dead letter');
    assert.equal(dead.properties.messageId, message.id);
    assert.deepEqual(dead.content, message.body);
  }
  assert.equal(service.paused, undefined);
  assert.deepEqual(f.trace.settled, []);
  assert.deepEqual(f.trace.drain(), []);
  return { kind: event.kind, bytes: timing.bodyBytes, ...(event.reason !== undefined && { reason: event.reason }) };
}

export async function pristineStartup(f: Fixture) {
  const mode = ['in_document', false] as const;
  const registration = definition(mode, 'direct');
  const pauses: string[] = [];
  const service = await f.open([registration], {
    observePause: ({ kind }) => {
      pauses.push(kind);
    }
  });
  await service.start();
  assert.deepEqual(await f.db.listCollections().toArray(), []);
  await f.deadLetterQueue();
  const valid = wire(0, 'not-handled');
  await receive(f, valid, []);
  const wrong = wire(0, 'bump');
  wrong.body = Buffer.from(JSON.stringify({ ...JSON.parse(wrong.body.toString()), partitionId: 'other' }));
  const limit = f.options.maxMessageBytes;
  const malformed = await boundary(f, service, { ...wire(0, 'bump'), body: Buffer.from('malformed') }, true);
  const wrongPartition = await boundary(f, service, wrong, true);
  const oversized = await boundary(f, service, padded('bump', limit + 1), true);
  const atLimit = await boundary(f, service, padded('not-handled', limit), false);
  await service.shutdown();
  assert.deepEqual(pauses, []);
  assert.deepEqual(f.trace.settled, []);
  for (const queue of [f.queue, f.dead]) assert.equal((await f.rabbit.checkQueue(queue)).messageCount, 0);
  assert.deepEqual(f.trace.drain(), []);
  assert.deepEqual(await f.db.listCollections().toArray(), []);
  await f.mark(false);
  return { malformed: malformed.reason, wrongPartition: wrongPartition.reason, oversized, atLimit };
}
