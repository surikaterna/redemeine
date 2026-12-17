import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { availableParallelism, cpus, loadavg, release } from 'node:os';
import { connect } from 'amqplib';
import { MongoClient } from 'mongodb';
import { fixture, required } from '../greenfield/fixture';
import { mongoWire } from '../greenfield/mongoWire';
import { rabbitAckProxy } from '../greenfield/rabbitAckProxy';
import { current, type Shape } from './current';
import { matched, settings, type Variant, variants } from './matched';
import { Meter } from './measure';
import { partition } from './workload';

function parseShape(shape: string | undefined): Shape {
  assert(shape === 'hot' || shape === 'disjoint' || shape === 'shared' || shape === 'sailing', 'Invalid backlog shape');
  return shape;
}

const shape = parseShape(process.argv[2]);
const variant = process.argv[4] as Variant | 'joined' | undefined;
assert(variant === undefined || variant === 'joined' || variants.includes(variant), 'Invalid backlog variant');
assert(!variant || (variant === 'joined') === (shape === 'sailing'));
const config = settings(!variant || variant === 'joined' ? 'serial' : variant);
const requested = variant === 'joined' ? 2 : config.deliveryWidth;
const proof = process.argv[5] === 'proof';

async function run(f: Awaited<ReturnType<typeof fixture>>, meter: Meter) {
  if (variant === 'joined') return current(f, 'sailing', meter, true);
  if (variant) {
    assert(shape === 'hot' || shape === 'shared' || shape === 'disjoint');
    return matched(f, shape, variant, meter, proof);
  }
  return current(f, shape, meter);
}

async function benchmark(f: Awaited<ReturnType<typeof fixture>>, meter: Meter) {
  const { deadLetterExchange, deadLetterRoutingKey } = f.options;
  await f.rabbit.assertExchange(deadLetterExchange, 'direct', { durable: true });
  await f.rabbit.assertQueue(f.queue, { durable: true, deadLetterExchange, deadLetterRoutingKey, arguments: { 'x-queue-type': 'classic' } });
  await f.deadLetterQueue();
  const workload = await run(f, meter);
  const ackFrames = f.measured?.rabbit.methods.filter((method) => method === '60.80').length;
  assert.equal(ackFrames, workload.ready);
  const final = await f.rabbit.checkQueue(f.queue);
  assert.equal(final.consumerCount, 0);
  assert.equal(final.messageCount, 0);
  const dead = (await f.rabbit.checkQueue(f.dead)).messageCount;
  assert.equal(dead, 0);
  const metrics = meter.report();
  if (variant) {
    await f.rabbit.deleteQueue(f.queue);
    await f.rabbit.deleteQueue(f.dead);
    await f.rabbit.deleteExchange(deadLetterExchange);
    await f.db.dropDatabase();
  }
  return {
    ...(variant && { variant, round: Number(process.env.BACKLOG_ROUND ?? 0), requestedDeliveryWidth: requested }),
    runner: 'greenfield',
    workload,
    queue: {
      type: 'classic',
      credit: meter.credit,
      deliveryConcurrency: metrics.peakDecodeToAckSlots,
      definitions: config.definitions,
      definitionConcurrency: config.definitionWidth,
      ackFrames,
      finalReady: final.messageCount,
      finalConsumers: final.consumerCount,
      dead
    },
    history: config.mode[1],
    placement: config.mode[0],
    durableOracle: 'passed',
    ...metrics
  };
}

async function host(mongo: MongoClient, rabbit: Awaited<ReturnType<typeof connect>>) {
  const { version } = await mongo.db('admin').command({ buildInfo: 1 });
  const { hosts } = await mongo.db('admin').command({ hello: 1 });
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
  return { environment: { ...environment, load: loadavg(), at: new Date().toISOString() }, hosts };
}

async function main() {
  const count = Number(process.env.BACKLOG_COUNT ?? 500);
  assert(Number.isSafeInteger(count) && count >= 10 && count <= 20000);
  const mongo = new MongoClient(required('REDEMEINE_MONGO_URI'));
  const url = required('REDEMEINE_RABBIT_URI');
  const rabbit = await connect(url);
  try {
    const { environment, hosts } = await host(mongo, rabbit);
    const taps = { mongo: await mongoWire(hosts), rabbit: await rabbitAckProxy(url, false) };
    try {
      const f = await fixture(mongo.db(`backlog_${randomUUID()}`), await rabbit.createConfirmChannel(), taps);
      const width = config.fallback || variant === 'joined' ? 1 : requested;
      const meter = new Meter(taps.mongo, variant ? 50 : 20, count, Number(process.argv[3] ?? 1), width, config.definitions);
      const target = variant ? { ...f, queue: partition, options: { ...f.options, queue: partition } } : f;
      const result = await benchmark(target, meter);
      console.log(JSON.stringify({ environment, ...result }));
    } finally {
      await Promise.all([taps.mongo.close(), taps.rabbit.close()]);
    }
  } finally {
    await Promise.all([mongo.close(), rabbit.close()]);
  }
}

await main();
