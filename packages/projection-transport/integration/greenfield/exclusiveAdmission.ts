import assert from 'node:assert/strict';
import type { GreenfieldProjectionService } from '../../src/greenfield';
import { awaitEvidence, count, definition, type Fixture, marker, type Mode, ORDER, viewRows, wire } from './fixture';
import { gates } from './gates';
import { rabbitDeliveryHold } from './rabbitDeliveryHold';
import { requireCommands } from './trace';

export async function asymmetricLoss(f: Fixture, mode: Mode, handoff: boolean) {
  const registration = definition(mode, 'direct');
  await viewRows(f.db, registration, ORDER.aggregateId);
  const proxy = await rabbitDeliveryHold(f.options.rabbitUrl);
  let service: GreenfieldProjectionService | undefined;
  let losses = 0;
  const open = () =>
    f.open([registration], {
      rabbitUrl: proxy.url,
      observeRabbitLoss: () => {
        losses += 1;
      }
    });
  const state = async () => ({ count: await count(f.db, registration), sequence: await marker(f.db, registration, ORDER.aggregateId) });
  try {
    service = await open();
    await service.start();
    await f.publish(wire(0, 'bump'));
    await awaitEvidence(() => proxy.holding || undefined, 'Rabbit sent N to old broker leg');
    proxy.dropClient();
    await awaitEvidence(() => losses === 1 || undefined, 'owner detected client leg loss');
    await f.publish(wire(1, 'bump'));
    await brokerDepth(f, 1, 1);
    assert.deepEqual(await state(), { count: 0, sequence: undefined });
    assert.equal(f.trace.commands.size, 0, 'N never reached local dispatch');
    service = await replacement(service, handoff, open, f);
    const refusal = await service.start().then(
      () => undefined,
      (error: unknown) => error
    );
    if (!refusal) {
      await assertLostEffect(f, mode, proxy, state);
    }
    assert.match(String(refusal), /ACCESS_REFUSED.*exclusiv/i);
    await brokerDepth(f, 1, 1);
    assert.deepEqual(await state(), { count: 0, sequence: undefined });
    assert.equal(f.trace.settled.length, 0);
    assert.equal(service.paused, undefined);
    assert.equal(proxy.connections, 2, 'no automatic reconnect');
    proxy.dropBroker();
    await brokerDepth(f, 2, 0);
    await service.start(); // Retry the failed admission explicitly, with no reset or resume required.
    const first = await settled(f, true);
    const next = await settled(f, false);
    assert(first.settlementCall <= next.received);
    await brokerDepth(f, 0, 1);
    assert.deepEqual(await state(), { count: 2, sequence: 1 });
    if (mode[1]) assert.equal(await f.db.collection('changes').countDocuments({}), 2);
    await service.shutdown();
    console.log(`Exclusive admission: ${mode.join('/')} ${handoff ? 'successor' : 'same owner'} refused; redelivered N then N+1, both applied.`);
  } finally {
    await proxy.close();
    await service?.shutdown();
  }
  await f.mark(false);
}

async function replacement(service: GreenfieldProjectionService, handoff: boolean, open: () => Promise<GreenfieldProjectionService>, f: Fixture) {
  if (!handoff) {
    await service.stop();
    await f.mark(true);
    return service;
  }
  await service.shutdown();
  await f.mark(false);
  return open();
}

async function brokerDepth(f: Fixture, ready: number, consumers: number) {
  await awaitEvidence(async () => {
    const queue = await f.rabbit.checkQueue(f.queue);
    return (queue.messageCount === ready && queue.consumerCount === consumers) || undefined;
  }, `Rabbit queue: ${ready} ready, ${consumers} consumers`);
}

async function settled(f: Fixture, redelivered: boolean) {
  const { event, timing } = await awaitEvidence(() => f.trace.settled.shift(), 'replacement ACK');
  assert.equal(event.kind, 'ack');
  assert.equal(timing.redelivered, redelivered);
  return timing;
}

async function assertLostEffect(
  f: Fixture,
  mode: Mode,
  proxy: Awaited<ReturnType<typeof rabbitDeliveryHold>>,
  state: () => Promise<{ count: number | undefined; sequence: unknown }>
): Promise<never> {
  const first = await settled(f, false);
  requireCommands(f.trace.sample(f.db.databaseName, first), gates(mode).direct);
  assert.deepEqual(await state(), { count: 1, sequence: 1 });
  proxy.dropBroker();
  const replay = await settled(f, true);
  requireCommands(f.trace.sample(f.db.databaseName, replay), gates(mode).duplicate);
  const final = await state();
  assert.deepEqual(final, { count: 1, sequence: 1 });
  throw new Error(`Lost effect: replacement applied N+1 with old broker leg alive; redelivered N ACKed as duplicate: ${JSON.stringify(final)}.`);
}
