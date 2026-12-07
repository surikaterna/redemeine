import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  type ProjectionGreenfieldHistoryReceipt, type ProjectionJsonValue, replayProjectionChangeTransition
} from '@redemeine/projection-runtime-core';
import { BSON, type Db, type MongoClient } from 'mongodb';
import { createGreenfieldProjectionCommitCoordinator } from '../../../projection-worker-core/src';
import { durable, fixture, order, orderSource, scope, turn } from './fixture';

export async function primitiveNoopReceipts(client: MongoClient, db: Db) {
  const f = fixture(client, db, 'in_document', true, true);
  const values = [null, 1, 'same', true] as const;
  const { process } = createGreenfieldProjectionCommitCoordinator<[ProjectionJsonValue]>({
    store: f.store, definitions: [{ generation: scope.projectionGeneration, projectionChanges: 'changes', definition: {
      name: scope.projectionName, deduplication: { strategy: 'in_document' }, subscriptions: [],
      initialState: () => null as ProjectionJsonValue, identity: (event) => event.payload.target as string,
      fromStream: { aggregate: order, handlers: { noop() {} } }
    } }]
  });
  try {
    for (const [seq, state] of values.entries()) {
      const target = String(seq);
      await f.views.insertOne({ _id: target, state, revision: 1, incarnation: randomUUID() });
      const input = turn(seq + 1, order, orderSource, ['noop', { target }]);
      assert.equal((await process(input)).status, 'completed');
      const receipt = await f.changes.findOne<ProjectionGreenfieldHistoryReceipt>({ commitId: input.commitId }, durable);
      const transition = receipt!.targets[0]!.transitions[0]!;
      assert.equal(transition.changeType, 'noop');
      assert.deepEqual(transition.patch, []);
      assert.equal((await f.state(target))?.state, replayProjectionChangeTransition(state, transition));
      assert.equal((await f.state(target))?.revision, 2);
      assert.equal(await f.marker(target), seq + 1);
    }
  } finally {
    await f.close();
  }
}

const initial = () => ({
  note: 'small', blob: 'x'.repeat(9 * 1024 * 1024), fields: { a: 1, b: 2, c: 3 }, observed: [] as string[][]
});

export async function localizedOrderReceipts(client: MongoClient, db: Db) {
  const f = fixture(client, db, 'in_document', true, true);
  const { process } = createGreenfieldProjectionCommitCoordinator<[ReturnType<typeof initial>]>({
    store: f.store, definitions: [{ generation: scope.projectionGeneration, projectionChanges: 'changes', definition: {
      name: scope.projectionName, deduplication: { strategy: 'in_document' }, initialState: initial, identity: () => order.aggregateId,
      subscriptions: [],
      fromStream: { aggregate: order, handlers: {
        seed() {},
        move(draft, event) {
          const key = event.payload.key as 'a' | 'b';
          const value = draft.fields[key];
          Reflect.deleteProperty(draft.fields, key);
          draft.fields[key] = value;
        },
        root(draft) {
          Reflect.deleteProperty(draft, 'note');
          draft.note = 'updated';
        },
        observe(draft) { draft.observed.push(Object.keys(draft.fields), Object.keys(draft)); }
      } }
    } }]
  });
  try {
    assert.equal((await process(turn(0, order, orderSource, ['seed']))).status, 'completed');
    const input = turn(1, order, orderSource, ['move', { key: 'a' }], ['observe'], ['move', { key: 'b' }], ['root'], ['observe']);
    const result = await process(input);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    const row = await f.state(order.aggregateId);
    assert.equal(row?.revision, 2);
    assert.equal(await f.marker(order.aggregateId), 1);
    assert.deepEqual(row?.state.observed, [
      ['b', 'c', 'a'], ['note', 'blob', 'fields', 'observed'], ['c', 'a', 'b'], ['blob', 'fields', 'observed', 'note']
    ]);
    const receipt = await f.changes.findOne<ProjectionGreenfieldHistoryReceipt>({ commitId: input.commitId }, durable);
    assert.ok(BSON.calculateObjectSize(receipt!) < 2048);
    const transitions = receipt!.targets[0]!.transitions;
    assert.deepEqual(transitions[3]!.patch, [{ op: 'remove', path: '/note' }, { op: 'add', path: '/note', value: 'updated' }]);
    const replayed = transitions.reduce<ProjectionJsonValue | undefined>(replayProjectionChangeTransition, initial());
    assert.equal(JSON.stringify(replayed), JSON.stringify(row?.state));
  } finally {
    await f.close();
  }
}
