import assert from 'node:assert/strict';
import { MAX_JOIN_TARGETS, type ProjectionJsonValue } from '@redemeine/projection-runtime-core';
import type { Db, MongoClient } from 'mongodb';
import { definition, fixture, order, orderSource, type Placement, port, requireTrace, sail, sailSource, turn } from './fixture';

function nested(levels: number): ProjectionJsonValue {
  let value: ProjectionJsonValue = 'leaf';
  for (let i = 0; i < levels; i++) value = { value };
  return value;
}

export async function capacityCases(client: MongoClient, db: Db, placement: Placement, history: boolean) {
  const f = fixture(client, db, placement, history, true);
  const base = definition(placement, true);
  await f.seed(order.aggregateId);
  const initial = await f.state(order.aggregateId);
  const { process } = f.dispatch({
    ...base,
    fromStream: { aggregate: order, handlers: {
      tooDeep(draft) { if (draft) draft.values = nested(220); },
      tooLarge(draft) { if (draft) draft.values = 'x'.repeat(16 * 1024 * 1024); },
      fits(draft) { if (draft) draft.values = nested(90); }
    } }
  });
  try {
    for (const [type, message] of [['tooDeep', /100 BSON nesting levels/], ['tooLarge', /16 MiB/]] as const) {
      f.commands.length = 0;
      const outcome = await process(turn(0, order, orderSource, [type]));
      assert.equal(outcome.status, 'terminal', JSON.stringify(outcome));
      assert.match(outcome.reason, message);
      requireTrace(f.commands, placement === 'in_document'
        ? ['find:views'] : ['find:views', 'find:engine', 'commitTransaction:admin']);
      assert.deepEqual(await f.store.resolvePendingCommit(), { status: 'idle' });
      assert.deepEqual(await f.state(order.aggregateId), initial);
      assert.equal(await f.marker(order.aggregateId), undefined);
      assert.equal(await f.engine.countDocuments(), 0);
      assert.equal(await f.changes.countDocuments(), 0);
      assert.deepEqual((await db.listCollections().toArray()).map((row) => row.name), ['views']);
    }
    assert.equal((await process(turn(0, order, orderSource, ['fits']))).status, 'completed');
    const view = await f.state(order.aggregateId);
    assert.equal(view?.revision, 2);
    assert.deepEqual(view?.state.values, nested(90));
    assert.equal(await f.marker(order.aggregateId), 0);
    assert.equal(await f.changes.countDocuments(), Number(history));
    await f.close();
  } finally {
    f.stopTracing();
  }
}

export async function membershipCapacity(client: MongoClient, db: Db, placement: Placement, history: boolean) {
  const f = fixture(client, db, placement, history, false);
  const ids = Array.from({ length: MAX_JOIN_TARGETS }, (_, index) => `T${String(index).padStart(4, '0')}`);
  const { process } = f.dispatch({
    ...definition(placement, false),
    joinStreams: [
      { aggregate: order, handlers: {} },
      { aggregate: port, handlers: { report: () => assert.fail('Over-limit recipients were visited.') }, candidateSelectors: { report: () => 'Overflow' } }
    ]
  });
  try {
    await f.seed(...ids);
    await f.seedMembers(ids);
    await f.seedMembers(ids, port);
    f.commands.length = 0;
    assert.equal((await process(turn(0, sail, sailSource, ['attach', { target: 'Overflow', order: true }]))).status, 'terminal');
    assert.equal((await process(turn(0, port, orderSource, ['report']))).status, 'terminal');
    assert(!f.commands.some(({ commandName }) => ['insert', 'update', 'delete'].includes(commandName)));
    assert.deepEqual(await f.members(), ids);
    assert.deepEqual(await f.members(port), ids);
    assert.equal(await f.state('Overflow'), null);
    assert.equal(await f.marker('Overflow', sailSource), undefined);
    assert.equal(await f.changes.countDocuments(), 0);
  } finally { await f.close(); }
}
