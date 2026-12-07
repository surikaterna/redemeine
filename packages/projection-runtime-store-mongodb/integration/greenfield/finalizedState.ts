import assert from 'node:assert/strict';
import { type ProjectionGreenfieldHistoryReceipt, replayProjectionChangeTransition } from '@redemeine/projection-runtime-core';
import type { Db, MongoClient } from 'mongodb';
import { definition, durable, fixture, order, orderSource, type Placement, turn } from './fixture';

const initial = () => ({ count: 0, values: { fields: { a: 1, b: 2 }, array: [1, 2], observed: [] as string[] } });
type Values = ReturnType<typeof initial>['values'];

export async function finalizedStateCases(client: MongoClient, db: Db, placement: Placement, history: boolean) {
  const f = fixture(client, db, placement, history, true);
  const def = definition(placement, true);
  def.initialState = initial;
  def.fromStream = { aggregate: order, handlers: {
    seed() {},
    reorder(draft) { (draft!.values as Values).fields = { b: 2, a: 1 }; },
    observe(draft) {
      const values = draft!.values as Values;
      values.observed = Object.keys(values.fields);
    },
    equalArray(draft) {
      const values = draft!.values as Values;
      values.array = [...values.array];
    },
    netNoop(draft) {
      const values = draft!.values as Values;
      values.array[0] = 3;
      values.array[0] = 1;
    }
  } };
  const { process } = f.dispatch(def);
  try {
    assert.equal((await process(turn(0, order, orderSource, ['seed']))).status, 'completed');
    const input = turn(1, order, orderSource, ['reorder'], ['observe'], ['equalArray'], ['netNoop']);
    assert.equal((await process(input)).status, 'completed');
    assert.equal((await process(input)).status, 'completed');
    const row = await f.state(order.aggregateId);
    assert.equal(row?.revision, 2);
    assert.equal(await f.marker(order.aggregateId), 1);
    assert.deepEqual(Object.keys(row?.state.values.fields), ['b', 'a']);
    assert.deepEqual(row?.state.values.observed, ['b', 'a']);
    if (!history) return;
    const receipt = await f.changes.findOne<ProjectionGreenfieldHistoryReceipt>({ commitId: input.commitId }, durable);
    const transitions = receipt!.targets[0]!.transitions;
    assert.deepEqual(transitions.map(({ changeType }) => changeType), ['update', 'update', 'update', 'noop']);
    const replayed = transitions.reduce<ReturnType<typeof replayProjectionChangeTransition>>(replayProjectionChangeTransition, initial());
    assert.deepEqual(replayed, row?.state);
    assert.deepEqual(Object.keys((replayed as ReturnType<typeof initial>).values.fields), ['b', 'a']);
  } finally {
    await f.close();
  }
}
