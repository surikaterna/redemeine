import { describe, expect, jest, test } from '@jest/globals';
import { projectionGreenfieldHistoryKey, replayProjectionChangeTransition, type ProjectionJsonValue } from '@redemeine/projection-runtime-core';
import { edit, fixture, Order, orderBinding, orderSource, placements, register, sailingSource, scope, seed, turn } from './greenfieldFixture';

const ids = ['A', 'B', 'C', 'D'];
const amended = (sequence: number, targets: string[]) =>
  turn(orderSource, sequence, 'Order', orderBinding.aggregateId, ['amended', { targets }]);

function sailing(placement: (typeof placements)[number][0], history: boolean) {
  const visits: string[] = [];
  const registration = register(placement, history, [{
    aggregate: Order, candidateSelectors: { amended: (event) => event.payload.targets as string[] },
    handlers: { amended(draft, event, context) {
      if (!draft) throw new Error('Expected seeded sailing view.');
      visits.push(draft.id);
      draft.count++;
      draft.attached = (event.payload.targets as string[]).includes(draft.id);
      if (draft.attached) context.subscribeTo(Order, orderBinding.aggregateId);
      else context.unsubscribeFrom(Order, orderBinding.aggregateId);
    } }
  }]);
  const f = fixture(placement, registration, {
    views: seed(...ids), memberships: [{ ...scope, ...orderBinding, targetDocumentIds: ['A', 'B'] }]
  });
  return { ...f, visits, counts: () => ids.map((id) => f.target(id)?.state),
    markers: () => ids.map((id) => f.target(id)?.sequence),
    receipts: () => f.store.inspectHistory().filter(({ sourceId }) => sourceId === orderSource) };
}

describe.each(placements)('sailing redelivery %s history=%s', (placement, history) => {
  test('A/B→A/C→A/B, with sorted unique visits and only real touched-target receipts', async () => {
    const f = sailing(placement, history);
    const first = amended(11, ['C', 'A', 'A']);
    await f.completed(first);
    expect(f.visits.splice(0)).toEqual(['A', 'B', 'C']);
    expect(f.members()).toEqual(['A', 'C']);
    expect(f.markers()).toEqual([11, 11, 11, undefined]);
    const intermediate = f.counts();
    expect(intermediate).toEqual([
      { id: 'A', count: 1, attached: true }, { id: 'B', count: 1, attached: false },
      { id: 'C', count: 1, attached: true }, { id: 'D', count: 0 }
    ]);

    const second = amended(12, ['B', 'A']);
    await f.completed(second);
    expect(f.visits.splice(0)).toEqual(['A', 'B', 'C']);
    expect(f.members()).toEqual(['A', 'B']);
    expect(f.markers()).toEqual([12, 12, 12, undefined]);
    expect(f.counts()).toEqual([
      { id: 'A', count: 2, attached: true }, { id: 'B', count: 2, attached: true },
      { id: 'C', count: 2, attached: false }, { id: 'D', count: 0 }
    ]);
    await f.completed(second);
    expect(f.visits).toEqual([]);
    expect(f.write).toHaveBeenCalledTimes(2);
    expect(f.write.mock.calls.map(([plan]) => plan.views.map(({ targetDocumentId }) => targetDocumentId))).toEqual([
      ['A', 'B', 'C'], ['A', 'B', 'C']
    ]);
    expect(f.receipts()).toHaveLength(history ? 2 : 0);
    for (const [step, receipt] of f.receipts().entries()) {
      expect(receipt.targets.map(({ targetDocumentId }) => targetDocumentId)).toEqual(['A', 'B', 'C']);
      const input = step === 0 ? first : second;
      expect(receipt).toMatchObject({ commitId: input.commitId, commitSequence: input.commitSequence });
      receipt.targets.forEach(({ targetDocumentId: id, transitions, previousRevision, revision }, index) => {
        expect([previousRevision, revision]).toEqual([step + 1, step + 2]);
        expect(transitions).toHaveLength(1);
        const before: ProjectionJsonValue | undefined = step === 0 ? { id, count: 0 } : intermediate[index];
        expect(replayProjectionChangeTransition(before, transitions[0]!)).toEqual((step === 0 ? intermediate : f.counts())[index]);
      });
    }
  });

  test('identical replay applies newly routed D and never rewrites the first receipt', async () => {
    const f = sailing(placement, history);
    const input = amended(11, ['C', 'A', 'A']);
    await f.completed(input);
    expect(f.visits.splice(0)).toEqual(['A', 'B', 'C']);
    const originalReceipt = f.receipts()[0];
    await f.completed(edit(0, 'attach', 'D'));
    expect(f.members()).toEqual(['A', 'C', 'D']);
    expect(f.markers()).toEqual([11, 11, 11, undefined]);
    await f.completed(input);
    expect(f.visits.splice(0)).toEqual(['D']);
    expect(f.members()).toEqual(['A', 'C']);
    expect(f.markers()).toEqual([11, 11, 11, 11]);
    expect(f.target('D')).toMatchObject({ state: { count: 1, attached: false }, version: { revision: 3 } });
    expect(f.write.mock.lastCall?.[0].views.map(({ targetDocumentId }) => targetDocumentId)).toEqual(['D']);
    await f.completed(input);
    expect(f.write).toHaveBeenCalledTimes(3);
    expect(f.visits).toEqual([]);
    expect(f.receipts()).toHaveLength(history ? 2 : 0);
    if (history) {
      const [first, second] = f.receipts();
      expect(first).toEqual(originalReceipt);
      expect(second).toMatchObject({ sourceId: orderSource, commitSequence: 11, commitId: input.commitId });
      expect(second!.applicationId).not.toBe(first!.applicationId);
      expect(second!._id).toBe(projectionGreenfieldHistoryKey(scope, orderSource, input.commitId, second!.applicationId));
      expect(second!.targets.map(({ targetDocumentId }) => targetDocumentId)).toEqual(['D']);
      expect(replayProjectionChangeTransition({ id: 'D', count: 0 }, second!.targets[0]!.transitions[0]!))
        .toEqual({ id: 'D', count: 1, attached: false });
    }
  });

  test('set membership adds and removes one target without replacing the other', async () => {
    const registration = register(placement, history, [{ aggregate: Order, handlers: {}, candidateSelectors: {} }]);
    const f = fixture(placement, registration, {
      views: seed('A', 'B'), memberships: [{ ...scope, ...orderBinding, targetDocumentIds: ['A'] }]
    });
    await f.completed(edit(0, 'attach', 'B'));
    expect(f.members()).toEqual(['A', 'B']);
    await f.completed(edit(1, 'detach', 'B'));
    expect(f.members()).toEqual(['A']);
  });

  test('a noop missing candidate is not materialized, including a same-turn attach that is undone', async () => {
    const visits = jest.fn();
    const init = jest.fn((id: string) => ({ id, count: 0 }));
    const reg = register(placement, history, [{
      aggregate: Order, candidateSelectors: { amended: () => ['X', 'X', 'A'] },
      handlers: { amended(draft, event, context) {
        visits(draft?.id ?? null);
        if (draft?.id !== 'X' || !event.payload.attach) return;
        context.subscribeTo(Order, event.aggregateId);
        if (event.payload.undo) context.unsubscribeFrom(Order, event.aggregateId);
      } }
    }]);
    reg.definition.initialState = init;
    const f = fixture(placement, reg, { views: [{ ...scope, targetDocumentId: 'A', state: null }] });
    await f.completed(turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['amended']));
    expect(visits.mock.calls).toEqual([[null], ['X']]);
    expect(init.mock.calls).toEqual([['X']]);
    expect(f.target('A')).toMatchObject({ state: null, sequence: 0, version: { revision: 2 } });
    expect(f.target('X')).toBeNull();
    expect(f.members()).toEqual([]);
    expect(f.store.inspectHistory()).toHaveLength(Number(history));
    if (history) expect(f.store.inspectHistory()[0]?.targets).toEqual([{
      targetDocumentId: 'A', previousRevision: 1, revision: 2,
      transitions: [expect.objectContaining({ changeType: 'noop', patch: [] })]
    }]);
    await f.completed(turn(orderSource, 1, 'Order', orderBinding.aggregateId, ['amended', { attach: true, undo: true }]));
    expect(f.target('X')).toBeNull();
    await f.completed(turn(orderSource, 2, 'Order', orderBinding.aggregateId, ['amended', { attach: true }]));
    expect(f.target('X')).toMatchObject({ state: { id: 'X', count: 0 }, sequence: 2, version: { revision: 1 } });
    expect(f.members()).toEqual(['X']);
    if (history) expect(f.store.inspectHistory().at(-1)?.targets[1]).toMatchObject({ previousRevision: null, revision: 1,
      transitions: [{ changeType: 'create', patch: [{ op: 'add', path: '', value: { id: 'X', count: 0 } }] }] });
  });

  test('no recipient and no handler both complete with no writes or receipts', async () => {
    const handler = jest.fn();
    const registration = register(placement, history, [{ aggregate: Order, handlers: { amended: handler }, candidateSelectors: {} }]);
    const f = fixture(placement, registration, { views: seed('A') });
    await f.completed(turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['amended']));
    await f.completed(turn(orderSource, 1, 'Order', orderBinding.aggregateId, ['unhandled']));
    expect(f.load).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    expect(f.store.inspectEngine()).toEqual([]);
    expect(f.store.inspectHistory()).toEqual([]);
    expect(f.target('A', sailingSource)).not.toHaveProperty('sequence');
  });
});
