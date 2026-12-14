import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { availableParallelism, cpus, release } from 'node:os';
import { connect } from 'amqplib';
import { MongoClient } from 'mongodb';
import { fixture, required } from '../greenfield/fixture';
import { mongoWire } from '../greenfield/mongoWire';
import { rabbitAckProxy } from '../greenfield/rabbitAckProxy';
import { current } from './current';
import { indexedBacklog } from './indexed';
import { Meter } from './measure';

async function benchmark(f: Awaited<ReturnType<typeof fixture>>, meter: Meter) {
  const shape = process.argv[2];
  assert(shape === 'indexed-disjoint' || shape === 'indexed' || shape === 'hot' || shape === 'disjoint' || shape === 'shared' || shape === 'sailing');
  const { deadLetterExchange, deadLetterRoutingKey } = f.options;
  await f.rabbit.assertExchange(deadLetterExchange, 'direct', { durable: true });
  await f.rabbit.assertQueue(f.queue, { durable: true, deadLetterExchange, deadLetterRoutingKey, arguments: { 'x-queue-type': 'classic' } });
  await f.deadLetterQueue();
  const workload =
    shape === 'indexed' || shape === 'indexed-disjoint' ? await indexedBacklog(f, meter, shape === 'indexed-disjoint') : await current(f, shape, meter);
  const ackFrames = f.measured?.rabbit.methods.filter((method) => method === '60.80').length;
  assert.equal(ackFrames, workload.ready);
  const final = await f.rabbit.checkQueue(f.queue);
  assert.equal(final.consumerCount, 0);
  assert.equal(final.messageCount, 0);
  const dead = (await f.rabbit.checkQueue(f.dead)).messageCount;
  assert.equal(dead, 0);
  const metrics = meter.report();
  return {
    runner: meter.indexed ? 'indexed' : 'greenfield',
    workload,
    queue: {
      type: 'classic',
      credit: meter.credit,
      deliveryConcurrency: 'peakActiveDeliveries' in metrics ? metrics.peakActiveDeliveries : 1,
      definitions: 1,
      definitionConcurrency: 1,
      ackFrames,
      finalReady: final.messageCount,
      finalConsumers: final.consumerCount,
      dead
    },
    history: false,
    placement: 'in_document',
    durableOracle: 'passed',
    ...metrics
  };
}

async function main() {
  const count = Number(process.env.BACKLOG_COUNT ?? 500);
  assert(Number.isSafeInteger(count) && count >= 10 && count <= 20000);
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
      const f = await fixture(mongo.db(`backlog_${randomUUID()}`), await rabbit.createConfirmChannel(), taps);
      const result = await benchmark(f, new Meter(taps.mongo, 20, count, Number(process.argv[3] ?? 1), process.argv[2]?.startsWith('indexed')));
      console.log(JSON.stringify({ environment, ...result }));
    } finally {
      await Promise.all([taps.mongo.close(), taps.rabbit.close()]);
    }
  } finally {
    await Promise.all([mongo.close(), rabbit.close()]);
  }
}

await main();
