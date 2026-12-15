import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connect } from 'amqplib';
import { MongoClient } from 'mongodb';
import type { GreenfieldProjectionService, LeanRabbitDeliveryTiming } from '../../src/greenfield';
import { ingress, preload } from '../backlog/measure';
import { awaitEvidence, count, definition, type Fixture, fixture, type Mode, marker, ORDER, required, viewRows, wire } from '../greenfield/fixture';
import { rabbitAckProxy } from '../greenfield/rabbitAckProxy';
import { rabbitDeliveryHold } from '../greenfield/rabbitDeliveryHold';
import { heldHead } from './heldHead';

async function depth(f: Fixture, ready: number, consumers: number) {
  await awaitEvidence(async () => {
    const queue = await f.rabbit.checkQueue(f.queue);
    return (queue.messageCount === ready && queue.consumerCount === consumers) || undefined;
  }, `${ready} ready, ${consumers} consumer(s)`);
}

async function halfClose(f: Fixture, credit: number, mode: Mode) {
  const proxy = await rabbitDeliveryHold(f.options.rabbitUrl);
  const registration = definition(mode, 'direct');
  let lost = false;
  const open = () =>
    f.open([registration], {
      ...ingress(credit),
      rabbitUrl: proxy.url,
      observeRabbitLoss: () => {
        lost = true;
      }
    });
  let service: GreenfieldProjectionService | undefined;
  try {
    service = await open();
    await service.start();
    await awaitEvidence(() => proxy.holding || undefined, 'held delivery');
    await depth(f, 1, 1);
    proxy.dropClient();
    await awaitEvidence(() => lost || undefined, 'client loss');
    await service.shutdown();
    await f.mark(false);
    service = await open();
    await assert.rejects(service.start(), /ACCESS_REFUSED.*exclusiv/i);
    assert.equal(await count(f.db, registration), 0);
    assert.equal(proxy.connections, 2);
    await depth(f, 1, 1);
    proxy.dropBroker();
    await depth(f, credit + 1, 0);
  } finally {
    await proxy.close();
    await service?.shutdown();
  }
}

async function lostAck(f: Fixture, credit: number, mode: Mode) {
  const proxy = await rabbitAckProxy(f.options.rabbitUrl);
  const registration = definition(mode, 'direct');
  const timings: LeanRabbitDeliveryTiming[] = [];
  let lost = false;
  const service = await f.open([registration], {
    ...ingress(credit),
    rabbitUrl: proxy.url,
    observeDeliveryTiming: (t) => {
      timings.push(t);
    },
    observeRabbitLoss: () => {
      lost = true;
    }
  });
  try {
    await service.start();
    await awaitEvidence(() => lost || undefined, 'dropped wire ACK and owner loss');
    await service.stop();
    assert.equal(proxy.dropped, 1);
    assert.equal(timings[0]?.event.kind, 'ack');
    assert.equal(timings[0]?.peakRawCount, credit);
    await depth(f, credit + 1, 0);
    // The local ACK call can admit another head before socket loss becomes visible.
    const applied = await count(f.db, registration);
    assert(applied && applied <= credit);
    assert.equal(await marker(f.db, registration, ORDER.aggregateId), applied);
    if (service.paused) await service.resumeDelivery();
    return applied;
  } finally {
    await proxy.close();
    await service.shutdown();
  }
}

async function replay(f: Fixture, credit: number, mode: Mode, ids: string[]) {
  const registration = definition(mode, 'direct');
  const timings: LeanRabbitDeliveryTiming[] = [];
  const service = await f.open([registration], {
    ...ingress(credit),
    observeDeliveryTiming: (t) => {
      timings.push(t);
    }
  });
  try {
    await service.start();
    await awaitEvidence(() => timings.length === ids.length || undefined, 'replay ACKs');
    assert.deepEqual(
      timings.map((t) => t.messageId),
      ids
    );
    assert.deepEqual(
      timings.map((t) => t.redelivered),
      ids.map((_, i) => i < credit)
    );
    assert.deepEqual(
      timings.map((t) => t.event),
      ids.map((_, i) => ({ kind: 'ack', deliveryTag: i + 1 }))
    );
    assert.equal(await count(f.db, registration), ids.length);
    assert.equal(await marker(f.db, registration, ORDER.aggregateId), ids.length);
  } finally {
    await service.shutdown();
  }
  await f.mark(false);
}

async function qualify(f: Fixture, credit: number, scenario: string, mode: Mode) {
  const { deadLetterExchange, deadLetterRoutingKey } = f.options;
  await f.rabbit.assertExchange(deadLetterExchange, 'direct', { durable: true });
  await f.rabbit.assertQueue(f.queue, { durable: true, deadLetterExchange, deadLetterRoutingKey, arguments: { 'x-queue-type': 'classic' } });
  await f.deadLetterQueue();
  let evidence: unknown;
  if (scenario === 'loss' || scenario === 'half') {
    const messages = Array.from({ length: credit + 1 }, (_, i) => wire(i + 1, 'bump'));
    await viewRows(f.db, definition(mode, 'direct'), ORDER.aggregateId);
    await preload(f, messages);
    if (scenario === 'loss') evidence = { appliedBeforeReplay: await lostAck(f, credit, mode) };
    else await halfClose(f, credit, mode);
    await replay(
      f,
      credit,
      mode,
      messages.map(({ id }) => id)
    );
  } else evidence = await heldHead(f, credit, scenario);
  if (scenario !== 'cancel') await depth(f, 0, 0);
  assert.equal((await f.rabbit.checkQueue(f.dead)).messageCount, 0);
  await f.clean();
  await f.rabbit.close();
  console.log(
    JSON.stringify({ revision: required('GREENFIELD_REVISION'), mongo: required('REDEMEINE_EXPECTED_MONGO_VERSION'), credit, scenario, mode, evidence })
  );
}

async function main() {
  const mongo = new MongoClient(required('REDEMEINE_MONGO_URI'));
  const rabbit = await connect(required('REDEMEINE_RABBIT_URI'));
  try {
    assert.equal(rabbit.connection.serverProperties.version, '4.1.4');
    assert.equal((await mongo.db('admin').command({ buildInfo: 1 })).version, required('REDEMEINE_EXPECTED_MONGO_VERSION'));
    const fresh = async () => fixture(mongo.db(`credit_${randomUUID()}`), await rabbit.createConfirmChannel());
    for (const credit of [1, 2, 10, 25, 50]) {
      for (const scenario of ['retry', 'pause', 'recover', 'cancel', 'half', 'loss']) {
        await qualify(await fresh(), credit, scenario, ['in_document', false]);
      }
      await qualify(await fresh(), credit, 'loss', ['own_record', false]);
    }
  } finally {
    await Promise.all([mongo.close(), rabbit.close()]);
  }
}

await main();
