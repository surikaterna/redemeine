import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { BSON, MongoClient } from 'mongodb';
import { scenarios } from './corpus.mjs';
import { methods } from './reads.mjs';

// Use the existing transport workspace's locked RabbitMQ client, with no runtime changes.
const require = createRequire(new URL('../../../projection-transport/package.json', import.meta.url));
export const { connect } = require('amqplib');
const queue = 'lookup-benchmark';
const collation = { locale: 'simple' };
const tx = { readPreference: 'primary', writeConcern: { w: 'majority', j: true } };

function amendment(request, original) {
  const { orderId, lineItems } = original.state.orders.at(-1);
  const { lineId, quantity } = lineItems.at(-1);
  return { request, orderId, lineId, quantity: quantity + 1, sequence: 2 };
}

async function apply(context, method, event) {
  const { views, engine, session } = context;
  const { rows, ids } = await methods[method](context, event.request);
  assert.equal(rows.length, 1);
  const { row } = rows[0];
  assert.deepEqual(ids, [row._id]);
  const line = row.state.orders.find(({ orderId }) => orderId === event.orderId)?.lineItems.find(({ lineId }) => lineId === event.lineId);
  assert(line && line.quantity + 1 === event.quantity);
  line.quantity = event.quantity;
  await session.withTransaction(async () => {
    const updated = await views.updateOne(
      { _id: row._id, revision: row.revision, incarnation: row.incarnation },
      { $set: { state: row.state, revision: row.revision + 1 } },
      { session, collation, upsert: false }
    );
    assert.equal(updated.modifiedCount, 1);
    const marker = { _id: `progress-${row._id}`, kind: 'cursor', sequence: event.sequence };
    await engine.replaceOne({ _id: marker._id }, marker, { session, collation, upsert: true });
  }, tx);
  return BSON.calculateObjectSize(row.state);
}

export async function consumer(connection, handle, queueName = queue) {
  const channel = await connection.createConfirmChannel();
  await channel.assertQueue(queueName, { durable: true });
  await channel.prefetch(1);
  let pending;
  await channel.consume(queueName, async (message) => {
    if (!pending) throw new Error('Unscheduled delivery');
    const { method, resolve, reject } = pending;
    try {
      assert(message && !message.fields.redelivered);
      const receive = performance.now();
      const result = await handle(method, JSON.parse(message.content.toString()));
      channel.ack(message);
      const ack = performance.now();
      resolve({ ...result, receive, ack });
    } catch (error) {
      reject(error);
    }
  });
  return {
    async send(method, body) {
      const handled = new Promise((resolve, reject) => { pending = { method, resolve, reject }; });
      const deadline = setTimeout(() => pending?.reject(new Error('Delivery did not reach ACK within 60 seconds')), 60_000);
      try {
        assert(channel.sendToQueue(queueName, body, { persistent: true }));
        const [result] = await Promise.all([handled, channel.waitForConfirms()]);
        return result;
      } finally {
        clearTimeout(deadline);
        pending = undefined;
      }
    },
    async close() {
      // Channel close round trip follows the ACKs; any unsettled delivery would be requeued.
      await channel.close();
      const verified = await connection.createChannel();
      assert.equal(await verified.get(queueName, { noAck: false }), false);
      await verified.deleteQueue(queueName);
      await verified.close();
    }
  };
}

async function checkedState(db, original, event) {
  const row = await db.collection('views').findOne({ _id: original._id });
  const marker = await db.collection('members').findOne({ _id: `progress-${original._id}` });
  const routing = await db.collection('members').findOne({ _id: event.request.members[0] });
  assert.equal(row.revision, 2);
  assert.equal(marker.sequence, event.sequence);
  assert.deepEqual(routing.targetDocumentIds, [original._id]);
  assert.equal(row.state.orders.at(-1).lineItems.at(-1).quantity, event.quantity);
  return createHash('sha256').update(BSON.serialize({ row, marker, routing })).digest('hex');
}

async function sample(context, readback, tap, broker, original, event, method) {
  const { views, engine, session } = context;
  await views.replaceOne({ _id: original._id }, original, { session });
  await engine.deleteOne({ _id: `progress-${original._id}` }, { session });
  const body = Buffer.from(JSON.stringify(event));
  tap.start();
  const start = performance.now();
  const { receive, ack, stateBsonBytes } = await broker.send(method, body);
  const wire = tap.stop();
  const actual = wire.map(({ command }) => command);
  const reads = method === 'lookup' ? ['aggregate'] : ['find', 'find'];
  assert.deepEqual(actual, [...reads, 'update', 'update', 'commitTransaction']);
  const sha256 = await checkedState(readback, original, event);
  return { publishToAckMs: ack - start, receiveToAckMs: ack - receive, eventBytes: body.length, stateBsonBytes, wire, sha256 };
}

async function cell(context, readback, tap, broker, scenario, schedule) {
  const request = scenario.request(0);
  const original = await context.views.findOne({ _id: request.candidates[0] }, { session: context.session });
  const event = amendment(request, original);
  const pairs = [];
  const orderings = schedule(scenario);
  console.error(`${scenario.name}: ${orderings.length - 4} measured ACK pairs + 4 warmups`);
  for (const { order } of orderings) {
    const result = { order };
    for (const method of order) result[method] = await sample(context, readback, tap, broker, original, event, method);
    assert.equal(result.lookup.sha256, result.twoFind.sha256);
    assert.equal(result.lookup.stateBsonBytes, result.twoFind.stateBsonBytes);
    pairs.push(result);
  }
  return { name: scenario.name, pairs: pairs.slice(4) };
}

export async function ackBenchmark(context, tap, clientOptions, schedule) {
  const independent = new MongoClient(tap.uri, clientOptions);
  const connection = await connect(process.env.LOOKUP_RABBIT_URI);
  try {
    const broker = await consumer(connection, async (method, event) => ({ stateBsonBytes: await apply(context, method, event) }));
    const runs = [];
    for (const scenario of scenarios().filter(({ name }) => name.endsWith('-hot'))) {
      runs.push(await cell(context, independent.db(context.db.databaseName), tap, broker, scenario, schedule));
    }
    await broker.close();
    return runs;
  } finally {
    await independent.close();
    await connection.close();
  }
}
