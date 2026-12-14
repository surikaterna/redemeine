import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { availableParallelism, cpus, release } from 'node:os';
import { connect } from 'amqplib';
import { MongoClient } from 'mongodb';
import { openGreenfieldProjectionService } from '../../src/greenfield';
import { Meter, preload } from '../backlog/measure';
import { type Fixture, fixture, required } from '../greenfield/fixture';
import { mongoWire } from '../greenfield/mongoWire';
import { rabbitAckProxy } from '../greenfield/rabbitAckProxy';
import { plan, registration, seed, verify } from './workload';

async function drain(f: Fixture, meter: Meter) {
  const { observeMongo: _unused, ...options } = f.options;
  let start: NodeJS.CpuUsage | undefined;
  let cpuMicros: NodeJS.CpuUsage | undefined;
  const service = await openGreenfieldProjectionService({
    ...options,
    definitions: [registration],
    observeDeliveryTiming(timing) {
      const tag = timing.event.deliveryTag;
      if (tag === meter.warmup) start = process.cpuUsage();
      if (tag === meter.warmup + meter.count && start) cpuMicros = process.cpuUsage(start);
      meter.observe(timing);
    },
    observePause: (pause) => meter.fail(new Error(`Worker paused: ${JSON.stringify(pause)}`)),
    observeRabbitLoss: () => meter.fail(new Error('Rabbit connection lost'))
  });
  try {
    await service.start();
    await meter.wait();
    assert.equal(service.paused, undefined);
  } finally {
    await service.shutdown();
  }
  await f.mark(false);
  assert(cpuMicros);
  return { cpuMicros, ...meter.report() };
}

async function benchmark(f: Fixture, meter: Meter) {
  const workload = plan(process.argv[2]!, Number(process.argv[3]), meter.warmup + meter.count);
  const { deadLetterExchange, deadLetterRoutingKey } = f.options;
  await f.rabbit.assertExchange(deadLetterExchange, 'direct', { durable: true });
  await f.rabbit.assertQueue(f.queue, { durable: true, deadLetterExchange, deadLetterRoutingKey, arguments: { 'x-queue-type': 'classic' } });
  await f.deadLetterQueue();
  const seedViewBytes = await seed(f, workload);
  const ready = await preload(f, workload.messages);
  const metrics = await drain(f, meter);
  await verify(f, workload);
  const ackFrames = f.measured?.rabbit.methods.filter((method) => method === '60.80').length;
  assert.equal(ackFrames, ready);
  const { consumerCount, messageCount } = await f.rabbit.checkQueue(f.queue);
  const dead = (await f.rabbit.checkQueue(f.dead)).messageCount;
  assert.deepEqual([consumerCount, messageCount, dead], [0, 0, 0]);
  return {
    runner: 'greenfield',
    workload: { shape: workload.shape, orders: workload.size, sources: workload.lanes.length, targets: workload.targets.length, seedViewBytes, ready },
    queue: {
      type: 'classic',
      credit: 1,
      deliveryConcurrency: 1,
      definitions: 1,
      definitionConcurrency: 1,
      ackFrames,
      finalReady: messageCount,
      finalConsumers: consumerCount,
      dead
    },
    history: false,
    placement: 'in_document',
    durableOracle: 'passed',
    ...metrics
  };
}

async function main() {
  const count = Number(process.env.BACKLOG_COUNT ?? 100);
  assert(Number.isSafeInteger(count) && count >= 10 && count <= 200);
  const mongo = new MongoClient(required('REDEMEINE_MONGO_URI'));
  const url = required('REDEMEINE_RABBIT_URI');
  const rabbit = await connect(url);
  try {
    const { version } = await mongo.db('admin').command({ buildInfo: 1 });
    const { hosts, primary } = await mongo.db('admin').command({ hello: 1 });
    assert.equal(version, required('REDEMEINE_EXPECTED_MONGO_VERSION'));
    assert.equal(hosts.length, 3);
    const rabbitVersion = rabbit.connection.serverProperties.version;
    assert.equal(rabbitVersion, '4.1.4');
    const environment = {
      revision: required('GREENFIELD_REVISION'),
      dirty: required('GREENFIELD_DIRTY'),
      node: process.version,
      kernel: release(),
      cpu: cpus()[0]?.model,
      parallelism: availableParallelism(),
      mongo: version,
      replicaMembers: hosts.length,
      rabbit: rabbitVersion
    };
    const taps = { mongo: await mongoWire(primary), rabbit: await rabbitAckProxy(url, false) };
    try {
      const f = await fixture(mongo.db(`amendments_${randomUUID()}`), await rabbit.createConfirmChannel(), taps);
      const result = await benchmark(f, new Meter(taps.mongo, 20, count));
      await f.clean();
      console.log(JSON.stringify({ environment, ...result }));
    } finally {
      await Promise.all([taps.mongo.close(), taps.rabbit.close()]);
    }
  } finally {
    await Promise.all([mongo.close(), rabbit.close()]);
  }
}

await main();
