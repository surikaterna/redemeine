import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { MongoClient } from 'mongodb';
import { qualificationIngress } from '../../src/leanIngress';
import { failCommand } from './brokerFaults';
import { identity } from './definitionOverlap';
import { awaitEvidence, count, definition, type Fixture, ORDER, viewRows, wireFrom } from './fixture';
import { mongoWire } from './mongoWire';
import { rabbitAckProxy } from './rabbitAckProxy';

export const directCases = ['ordered', 'two', 'cancel', 'unknown', 'lost', 'retry', 'cold', 'joined'] as const;
type Scenario = (typeof directCases)[number];
type Service = Awaited<ReturnType<Fixture['open']>>;
const windowLimits = (credit: number) => qualificationIngress({ credit, deliveryWidth: 2, brokerBodyBytes: 65536, budgetBytes: credit * 65536 });
const ingress = windowLimits(4);
const direct = () => definition(['in_document', false], 'direct');
const message = (target: string | string[], source = randomUUID(), sequence = 0) => wireFrom(ORDER, source, sequence, 'bump', { target });

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function signal() {
  let observed = false;
  return {
    notify: () => {
      observed = true;
    },
    seen: () => observed || undefined
  };
}

async function settled(f: Fixture, service: Service, messages: ReturnType<typeof message>[]) {
  await awaitEvidence(() => service.paused ?? (f.trace.settled.length === messages.length || undefined), 'ordered individual acknowledgements');
  await service.stop();
  assert.equal(service.paused, undefined);
  assert.deepEqual(
    f.trace.settled.map(({ timing }) => timing.messageId),
    messages.map(({ id }) => id)
  );
  assert(f.trace.settled.every(({ event }) => event.kind === 'ack'));
  assert.equal((await f.rabbit.checkQueue(f.queue)).messageCount, 0);
}

async function proveBoth(f: Fixture, service: Service, mongo: MongoClient, release: () => void) {
  await failCommand(mongo, 'alwaysOn', { appName: 'delivery', failCommands: ['commitTransaction'], writeConcernError: { code: 64, errmsg: 'lost proof' } });
  try {
    release();
    await awaitEvidence(() => service.paused, 'both uncertain');
    await service.stop();
    assert.equal(service.paused?.kind, 'unresolved');
    assert.equal(f.trace.settled.length, 0);
    await assert.rejects(service.resumeDelivery(), /not established/);
    await assert.rejects(service.resolvePendingCommit(), /not established/);
    await assert.rejects(f.open([direct()]), /owner active or unclean/);
  } finally {
    await failCommand(mongo, 'off');
  }
  const updates = f.trace
    .drain()
    .map(({ start }) => start)
    .filter(({ commandName }) => commandName === 'update');
  assert.equal(updates.length, 2);
  await service.resolvePendingCommit();
  const proof = f.trace.drain().map(({ start }) => start);
  assert(proof.every(({ commandName }) => commandName === 'commitTransaction'));
  assert.deepEqual(proof.map(identity).sort(), updates.map(identity).sort());
}

async function replay(f: Fixture, service: Service, messages: ReturnType<typeof message>[], scenario: 'lost' | 'unknown') {
  assert.equal((await f.rabbit.checkQueue(f.queue)).messageCount, messages.length);
  f.trace.settled.length = 0;
  // Loss is asynchronous: additional disjoint work may finish before the close signal.
  const before = scenario === 'unknown' ? 2 : f.trace.drain().filter(({ start }) => start.commandName === 'update').length;
  assert(before >= 2 && before <= 4);
  await service.start();
  await settled(f, service, messages);
  assert.deepEqual(
    f.trace.settled.map(({ timing }) => timing.redelivered),
    [true, true, true, true, false]
  );
  const updates = f.trace.drain().filter(({ start }) => start.commandName === 'update');
  assert.equal(updates.length + before, 5);
}

async function held(f: Fixture, mongo: MongoClient, scenario: Scenario) {
  const { primary } = await mongo.db('admin').command({ hello: 1 });
  const gates = [barrier(), barrier()];
  const release = () => gates.forEach((g) => g.resolve());
  let arrivals = 0;
  const relay = await mongoWire(primary, () => gates[arrivals++]?.promise);
  const proxy = await rabbitAckProxy(f.options.rabbitUrl, scenario === 'lost');
  const cancelled = signal();
  const lost = signal();
  const credit = scenario === 'two' ? 2 : 4;
  const service = await f.open([direct()], {
    ...windowLimits(credit),
    mongoUri: `${relay.uri}&appName=delivery`,
    rabbitUrl: proxy.url,
    onConsumerCancelled: cancelled.notify,
    observeRabbitLoss: lost.notify
  });
  const targets = scenario === 'unknown' ? [['A', 'AA'], ['B', 'BB'], 'C', 'D', 'E'] : ['A', 'B', 'C', 'D', 'E'];
  const messages = targets.map((target) => message(target));
  try {
    await viewRows(f.db, direct(), ...targets.flat());
    await service.start();
    await f.publish(messages[0]!);
    await awaitEvidence(() => arrivals === 1 || undefined, 'held original');
    for (const m of messages.slice(1)) await f.publish(m);
    await awaitEvidence(() => arrivals === 2 || undefined, 'both updates physically outstanding');
    await awaitEvidence(async () => (await f.rabbit.checkQueue(f.queue)).messageCount === messages.length - credit || undefined, 'full unacked window');
    const updates = [...f.trace.commands.values()].filter(({ start }) => start.commandName === 'update');
    assert.notDeepEqual(updates[0]!.start.command.lsid, updates[1]!.start.command.lsid);
    assert.equal(f.trace.settled.length, 0);
    if (scenario === 'unknown') await proveBoth(f, service, mongo, release);
    else await finishPair(f, service, scenario, gates, messages, cancelled, lost);
    if (scenario === 'lost' || scenario === 'unknown') await replay(f, service, messages, scenario);
    if (scenario !== 'cancel') assert.equal(proxy.methods.filter((method) => method === '60.80').length, messages.length + proxy.dropped);
    await service.shutdown();
    for (const [i, id] of targets.flat().entries()) assert.equal(await count(f.db, direct(), id), scenario === 'cancel' && i >= 2 ? 0 : 1);
  } finally {
    release();
    await Promise.all([relay.close(), proxy.close()]);
  }
}

async function finishPair(
  f: Fixture,
  service: Service,
  scenario: Scenario,
  gates: ReturnType<typeof barrier>[],
  messages: ReturnType<typeof message>[],
  cancelled: ReturnType<typeof signal>,
  lost: ReturnType<typeof signal>
) {
  gates[1]!.resolve();
  await awaitEvidence(async () => (await count(f.db, direct(), 'B')) === 1 || undefined, 'follower durable first');
  assert.equal(f.trace.settled.length, 0);
  assert.equal([...f.trace.commands.values()].filter(({ start }) => start.commandName === 'find').length, 2);
  if (scenario === 'cancel') {
    await f.rabbit.deleteQueue(f.queue);
    await awaitEvidence(cancelled.seen, 'broker basic.cancel');
  }
  gates[0]!.resolve();
  if (scenario === 'ordered' || scenario === 'two') {
    await settled(f, service, messages);
    assert.equal(f.trace.settled[0]!.timing.peakRawCount, scenario === 'two' ? 2 : 4);
    return;
  }
  if (scenario === 'lost') await awaitEvidence(lost.seen, 'connection closed after lost ACK');
  await service.stop();
  if (service.paused) await service.resumeDelivery();
}

async function backlog(f: Fixture, mongo: MongoClient, scenario: Scenario) {
  const p = direct();
  const q = definition(['in_document', false], 'direct', 'viewsQ');
  const sources = [randomUUID(), randomUUID()];
  const messages = Array.from({ length: 60 }, (_, i) => message(`target${i}`, sources[Math.floor(i / 2) % 2], i));
  if (scenario === 'retry') {
    q.definition.identity = () => 'shared';
    await viewRows(f.db, p, ...messages.map((_, i) => `target${i}`));
    await viewRows(f.db, q, 'shared');
  }
  const service = await f.open([p, q], { ...ingress, mongoUri: `${f.options.mongoUri}&appName=retry`, maxAttempts: 2 });
  await service.start();
  if (scenario === 'retry')
    await failCommand(mongo, { times: 1 }, { appName: 'retry', namespace: `${f.db.databaseName}.viewsQ`, failCommands: ['find'], errorCode: 2 });
  try {
    for (const { id, body } of messages) f.rabbit.sendToQueue(f.queue, body, { messageId: id, persistent: true });
    await f.rabbit.waitForConfirms();
    await settled(f, service, messages);
    const commands = f.trace.drain().map(({ start }) => start.command);
    const reads = commands.filter(({ find }) => find === 'views');
    if (scenario === 'retry') {
      assert.equal(await count(f.db, q, 'shared'), messages.length);
      assert.deepEqual(
        reads.map(({ filter }) => filter._id),
        ['target0', ...messages.map((_, i) => `target${i}`)]
      );
      assert.deepEqual(
        commands.filter(({ update }) => update).map(({ update }) => update),
        messages.flatMap(() => ['views', 'viewsQ'])
      );
    } else {
      assert.equal(reads.length, messages.length);
      for (const { lsid } of reads) assert.deepEqual(lsid, reads[0]!.lsid);
    }
    for (const i of messages.keys()) assert.equal(await count(f.db, p, `target${i}`), 1);
    await service.shutdown();
  } finally {
    if (scenario === 'retry') await failCommand(mongo, 'off');
  }
}

export async function directOverlap(f: Fixture, mongo: MongoClient, scenario: Scenario) {
  if (scenario === 'cold' || scenario === 'retry') return backlog(f, mongo, scenario);
  if (scenario !== 'joined') return held(f, mongo, scenario);
  const entry = definition(['in_document', false], 'plain');
  await assert.rejects(f.open([entry], { ...ingress, definitionWidth: 2 }), /two contexts/);
  const service = await f.open([entry], { ...ingress, maxAttempts: 1 });
  await service.start();
  const sail = { aggregateType: 'Sailing', aggregateId: 'vessel' };
  const source = randomUUID();
  const messages = [message('empty'), wireFrom(sail, randomUUID(), 0, 'attach'), wireFrom(ORDER, source, 0, 'clear'), wireFrom(ORDER, source, 1, 'bump')];
  for (const m of messages) await f.publish(m);
  await settled(f, service, messages);
  assert.equal(await count(f.db, entry, 'vessel'), 1);
  assert(!f.trace.drain().some(({ start }) => start.commandName === 'listCollections'));
  await service.shutdown();
}

export const routingCases = [2, 10, 50].flatMap((credit) =>
  (['throw', 'empty', 'staggered'] as const).map((mode) => ({ credit, mode, label: `routing_${credit}_${mode}` }))
);

async function provisionRoutingQueue(f: Fixture) {
  const { deadLetterExchange, deadLetterRoutingKey } = f.options;
  await f.rabbit.assertExchange(deadLetterExchange, 'direct', { durable: true });
  await f.rabbit.assertQueue(f.queue, { durable: true, deadLetterExchange, deadLetterRoutingKey, arguments: { 'x-queue-type': 'classic' } });
  await f.deadLetterQueue();
}

export async function routingFailure(f: Fixture, mongo: MongoClient, { credit, mode }: (typeof routingCases)[number]) {
  const p = direct();
  const q = definition(['in_document', false], 'direct', 'viewsQ');
  const source = randomUUID();
  const messages = ['a', 'b', 'c'].map((target, i) => message(target, source, i));
  const routed: string[] = [];
  q.definition.identity = ({ payload }) => {
    routed.push(String(payload.target));
    if (payload.target !== 'b') return 'shared';
    if (mode === 'empty') return '';
    throw new Error('Rejected by Q');
  };
  await viewRows(f.db, p, 'a', 'b', 'c');
  await viewRows(f.db, q, 'shared');
  await provisionRoutingQueue(f);
  const held = barrier();
  const started = signal();
  const { primary } = await mongo.db('admin').command({ hello: 1 });
  const relay = await mongoWire(primary, () => {
    started.notify();
    return mode === 'staggered' ? held.promise : undefined;
  });
  const service = await f.open([p, q], { ...windowLimits(credit), mongoUri: relay.uri });
  try {
    const preload = mode === 'staggered' ? 1 : messages.length;
    for (const m of messages.slice(0, preload)) await f.publish(m);
    assert.equal((await f.rabbit.checkQueue(f.queue)).messageCount, preload);
    await service.start();
    if (mode === 'staggered') {
      await awaitEvidence(started.seen, 'held predecessor update');
      for (const m of messages.slice(1)) await f.publish(m);
      await awaitEvidence(() => routed.length === 2 || undefined, 'second routing failed before release');
      held.resolve();
    }
    await awaitEvidence(() => service.paused, 'ordered routing failure');
    await service.stop();
    assert.equal(service.paused?.kind, 'terminal');
    await assert.rejects(service.resumeDelivery(), /not established/);
    assert.deepEqual(routed, ['a', 'b']);
    await checkRoutingFailure(f, p, q, messages);
  } finally {
    held.resolve();
    await service.shutdown().finally(() => relay.close());
  }
}

async function checkRoutingFailure(f: Fixture, p: ReturnType<typeof direct>, q: ReturnType<typeof direct>, messages: ReturnType<typeof message>[]) {
  assert.deepEqual(
    f.trace.settled.map(({ event }) => [event.kind, event.deliveryTag]),
    [
      ['ack', 1],
      ['permanent', 2]
    ]
  );
  assert.deepEqual(
    f.trace
      .drain()
      .filter(({ start }) => start.commandName === 'find')
      .map(({ start }) => start.command.filter._id),
    ['a', 'shared']
  );
  assert.equal(await count(f.db, p, 'a'), 1);
  assert.equal(await count(f.db, q, 'shared'), 1);
  for (const id of ['b', 'c']) assert.equal(await count(f.db, p, id), 0);
  assert.equal((await f.rabbit.checkQueue(f.queue)).messageCount, 1);
  const ready = await f.rabbit.get(f.queue, { noAck: true });
  assert(ready && ready.properties.messageId === messages[2]!.id);
  const dead = await awaitEvidence(async () => (await f.rabbit.get(f.dead, { noAck: true })) || undefined, 'routing failure dead letter');
  assert.equal(dead.properties.messageId, messages[1]!.id);
  assert.equal((await f.rabbit.checkQueue(f.dead)).messageCount, 0);
}
