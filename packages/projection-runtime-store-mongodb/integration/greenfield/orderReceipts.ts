import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type ProjectionGreenfieldHistoryReceipt, type ProjectionJsonValue, replayProjectionChangeTransition } from '@redemeine/projection-runtime-core';
import { BSON, type Db, type MongoClient } from 'mongodb';
import { createGreenfieldProjectionCommitCoordinator } from '../../../projection-worker-core/src';
import { durable, fixture, order, orderSource, scope, turn } from './fixture';

export async function primitiveNoopReceipts(client: MongoClient, db: Db) {
  const f = fixture(client, db, 'in_document', true, true);
  const values = [null, 1, 'same', true] as const;
  const { process } = createGreenfieldProjectionCommitCoordinator<[ProjectionJsonValue]>({
    store: f.store,
    definitions: [
      {
        generation: scope.projectionGeneration,
        projectionChanges: 'changes',
        definition: {
          name: scope.projectionName,
          deduplication: { strategy: 'in_document' },
          subscriptions: [],
          initialState: () => null as ProjectionJsonValue,
          identity: (event) => event.payload.target as string,
          fromStream: { aggregate: order, handlers: { noop() {} } }
        }
      }
    ]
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
  blob: 'x'.repeat(9 * 1024 * 1024),
  small: 11,
  end: 22,
  nested: { a: 1, b: 2, c: 3 }
});
const orders = [
  ['small', 'end', 'nested', 'blob'],
  ['end', 'nested', 'blob', 'small'],
  ['end', 'nested', 'small', 'blob']
];

export async function largeFieldOrderReceipts(client: MongoClient, db: Db, history: boolean) {
  const f = fixture(client, db, 'in_document', history, true);
  const trace: string[][] = [];
  const { process } = createGreenfieldProjectionCommitCoordinator<[ReturnType<typeof initial>]>({
    store: f.store,
    definitions: [
      {
        generation: scope.projectionGeneration,
        ...(history && { projectionChanges: 'changes' }),
        definition: {
          name: scope.projectionName,
          deduplication: { strategy: 'in_document' },
          initialState: initial,
          identity: () => order.aggregateId,
          subscriptions: [],
          fromStream: {
            aggregate: order,
            handlers: {
              moveBig(draft) {
                const value = draft.blob;
                Reflect.deleteProperty(draft, 'blob');
                draft.blob = value;
              },
              moveSmall(draft) {
                const value = draft.small;
                Reflect.deleteProperty(draft, 'small');
                draft.small = value;
              },
              observe(draft) {
                trace.push(Object.keys(draft));
              }
            }
          }
        }
      }
    ]
  });
  try {
    const before = initial();
    await f.views.insertOne({ _id: order.aggregateId, state: before, revision: 1, incarnation: randomUUID() });
    const input = turn(1, order, orderSource, ['moveBig'], ['observe'], ['moveSmall'], ['observe'], ['moveBig'], ['observe']);
    const result = await process(input);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    const row = await f.state(order.aggregateId);
    assert.equal(row?.revision, 2);
    assert.equal(await f.marker(order.aggregateId), 1);
    assert.deepEqual(trace, orders);
    assert.deepEqual(Object.keys(row?.state), orders[2]);
    assert.deepEqual(row?.state, before);
    const receipt = await f.changes.findOne<ProjectionGreenfieldHistoryReceipt>({ commitId: input.commitId }, durable);
    if (history) assertLargeFieldReceipt(receipt, before, row?.state);
    else assert.equal(receipt, null);
  } finally {
    await f.close();
  }
}

function assertLargeFieldReceipt(receipt: ProjectionGreenfieldHistoryReceipt | null, before: ReturnType<typeof initial>, persisted: unknown) {
  assert.ok(receipt && BSON.calculateObjectSize(receipt) < 2048);
  const transitions = receipt.targets[0]!.transitions;
  assert.equal(transitions.length, 6);
  let replayed: ProjectionJsonValue | undefined = before;
  for (const transition of transitions) {
    assert.equal(transition.changeType, 'noop');
    assert.deepEqual(transition.patch, []);
    replayed = replayProjectionChangeTransition(replayed, transition);
    assert.deepEqual(replayed, persisted);
  }
}
