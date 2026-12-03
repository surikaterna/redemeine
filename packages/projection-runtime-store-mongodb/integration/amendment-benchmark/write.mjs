import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { methods } from '../lookup-benchmark/reads.mjs';

const collation = { locale: 'simple' };
const tx = { readPreference: 'primary', writeConcern: { w: 'majority', j: true } };

export const techniques = ['full', 'field'];
export const markerId = (id) => `progress-${id}`;
export const guard = (row) => ({ _id: row._id, revision: row.revision, incarnation: row.incarnation });

export class RejectedWrite extends Error {}

function identify(row, event) {
  const orderIndex = row.state.orders.findIndex(({ orderId, shipmentId }) => orderId === event.orderId && shipmentId === event.shipmentId);
  const lines = row.state.orders[orderIndex]?.lineItems;
  const lineIndex = lines?.findIndex(({ lineId }) => lineId === event.lineId);
  const line = lines?.[lineIndex];
  assert(line, 'Order and line must exist at the read revision');
  return { orderIndex, lineIndex, line };
}

export function updateFor(method, row, { orderIndex, lineIndex, line }) {
  assert(techniques.includes(method));
  const revision = row.revision + 1;
  if (method === 'full') return { $set: { state: row.state, revision } };
  return { $set: { [`state.orders.${orderIndex}.lineItems.${lineIndex}.quantity`]: line.quantity, revision } };
}

export async function persist({ views, engine, session }, row, event, update) {
  const options = { session, collation, upsert: false };
  const begin = performance.now();
  let viewUpdateMs;
  await session.withTransaction(async () => {
    const viewStart = performance.now();
    const result = await views.updateOne(guard(row), update, options);
    viewUpdateMs = performance.now() - viewStart;
    if (result.matchedCount !== 1) throw new RejectedWrite('view CAS');
    assert.equal(result.modifiedCount, 1);
    const marker = await engine.updateOne(
      { _id: markerId(row._id), kind: 'cursor', sequence: event.sequence - 1 },
      { $set: { sequence: event.sequence } },
      options
    );
    if (marker.matchedCount !== 1) throw new RejectedWrite('cursor CAS');
    assert.equal(marker.modifiedCount, 1);
  }, tx);
  return { transactionMs: performance.now() - begin, viewUpdateMs, writeItems: { view: 1, cursor: 1 } };
}

export async function amend(context, method, event) {
  const { rows, ids } = await methods.twoFind(context, event.request);
  assert.equal(rows.length, 1);
  const { row, raw } = rows[0];
  assert.deepEqual(ids, [row._id]);
  const identifyStart = performance.now();
  const target = identify(row, event);
  const identifyMs = performance.now() - identifyStart;
  assert.equal(target.line.quantity + 1, event.quantity);
  target.line.quantity = event.quantity;
  const conversionStart = performance.now();
  const update = updateFor(method, row, target);
  const conversionMs = performance.now() - conversionStart;
  const timing = await persist(context, row, event, update);
  return { ...timing, identifyMs, conversionMs, fullViewBsonBytes: raw.length, raw };
}
