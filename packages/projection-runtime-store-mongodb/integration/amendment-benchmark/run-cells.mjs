import assert from 'node:assert/strict';
import { BSON } from 'mongodb';
import { shuffle } from '../lookup-benchmark/corpus.mjs';
import { explainFinds } from '../lookup-benchmark/reads.mjs';
import { cursor, readback, restore, sha256 } from './evidence.mjs';
import { techniques } from './write.mjs';

export function fixture(request, raw, iteration) {
  const original = BSON.deserialize(raw);
  // The #185 membership key is a stable alias for one embedded shipment per sailing.
  const orderIndex = Math.floor(original.state.orders.length * 0.8);
  const { orderId, shipmentId, lineItems } = original.state.orders[orderIndex];
  const lineIndex = iteration % lineItems.length;
  const { lineId, quantity } = lineItems[lineIndex];
  const event = { request, orderId, shipmentId, lineId, quantity: quantity + 1, sequence: iteration + 2 };
  return { original, position: { orderIndex, lineIndex }, event };
}

function expected(raw, { position, event }) {
  const row = BSON.deserialize(raw);
  row.revision++;
  row.state.orders[position.orderIndex].lineItems[position.lineIndex].quantity = event.quantity;
  return {
    view: sha256(BSON.serialize(row)),
    marker: sha256(BSON.serialize(cursor(row, event.sequence))),
    routing: sha256(BSON.serialize({ _id: event.request.members[0], kind: 'members', targetDocumentIds: [row._id] }))
  };
}

async function trial(run, method, { original, event }, body) {
  const { context, independent, tap, broker, resources } = run;
  await restore(context, original, event.sequence - 1);
  const mongoBefore = resources.mongo();
  tap.start();
  const cpu = process.cpuUsage();
  const { raw, receive, ack, ...measurements } = await broker.send(method, body);
  const { user, system } = process.cpuUsage(cpu);
  const mongoAfter = resources.mongo();
  const wire = tap.stop();
  assert.deepEqual(
    wire.map(({ command }) => command),
    ['find', 'find', 'update', 'update', 'commitTransaction']
  );
  const durable = await readback(independent, original._id, event.request.members[0]);
  return {
    ...measurements,
    receiveToAckMs: ack - receive,
    clientCpuUsec: user + system,
    mongoCpuUsec: mongoBefore ? mongoAfter.cpuUsec - mongoBefore.cpuUsec : null,
    mongoThrottledUsec: mongoBefore ? mongoAfter.throttledUsec - mongoBefore.throttledUsec : null,
    mongoMemoryBytes: mongoAfter?.memoryBytes ?? null,
    wire,
    preSha256: sha256(raw),
    durable: Object.fromEntries(Object.entries(durable).map(([key, value]) => [key, sha256(value)]))
  };
}

async function pair(run, scenario, id, order, raw, iteration) {
  const data = fixture(scenario.request(id), raw, iteration);
  const after = expected(raw, data);
  const preSha256 = sha256(raw);
  const body = Buffer.from(JSON.stringify(data.event));
  const result = { id, order, iteration, eventBytes: body.length, position: data.position };
  for (const method of order) {
    const sample = await trial(run, method, data, body);
    assert.equal(sample.preSha256, preSha256);
    assert.equal(sample.fullViewBsonBytes, raw.length);
    assert.deepEqual(sample.durable, after);
    result[method] = sample;
  }
  assert.deepEqual(result.full.wire.slice(0, 2), result.field.wire.slice(0, 2));
  assert.deepEqual(result.full.wire.slice(3), result.field.wire.slice(3));
  return result;
}

function schedule(scenario, count, rnd) {
  const ids = [];
  while (ids.length < count) ids.push(...shuffle([...scenario.ids], rnd));
  const orders = shuffle(
    Array.from({ length: count }, (_, i) => (i % 2 ? [...techniques].reverse() : [...techniques])),
    rnd
  );
  return orders.map((order, i) => ({ id: ids[i], order }));
}

function resourcesAtBoundary(resources) {
  return { mongo: resources.mongo(), rabbit: resources.rabbit(), client: process.memoryUsage(), clientPeakRssKiB: process.resourceUsage().maxRSS };
}

export async function cell(run, scenario, count, rnd) {
  const warmups = Math.max(8, scenario.ids.length);
  console.error(`${scenario.name}: ${warmups} warmup + ${count} measured pairs`);
  const { context } = run;
  const originals = new Map();
  for (const id of scenario.ids) {
    const raw = await context.views.findOne({ _id: scenario.request(id).candidates[0] }, { session: context.session, raw: true });
    assert(raw);
    originals.set(id, raw);
  }
  const sample = ({ id, order }, i) => pair(run, scenario, id, order, originals.get(id), i);
  for (const [i, step] of schedule(scenario, warmups, rnd).entries()) await sample(step, i);
  global.gc();
  const before = resourcesAtBoundary(run.resources);
  const pairs = [];
  for (const [i, step] of schedule(scenario, count, rnd).entries()) pairs.push(await sample(step, i + warmups));
  const after = resourcesAtBoundary(run.resources);
  for (const raw of originals.values()) await restore(context, BSON.deserialize(raw), 1);
  const plans = await explainFinds(context, scenario.request(scenario.ids[0]));
  for (const plan of Object.values(plans)) {
    assert(
      plan.plan.some((stage) => stage === 'IXSCAN' || stage === 'EXPRESS_IXSCAN' || stage === 'IDHACK'),
      JSON.stringify(plan)
    );
    assert.equal(plan.nReturned, 1);
    assert.equal(plan.totalDocsExamined, 1);
    assert.equal(plan.totalKeysExamined, 1);
  }
  return { name: scenario.name, plans, warmups, before, after, pairs };
}
