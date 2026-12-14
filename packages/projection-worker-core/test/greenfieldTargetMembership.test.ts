import { describe, expect, jest, test } from '@jest/globals';
import { createProjection } from '@redemeine/projection';
import { MAX_JOIN_TARGETS } from '@redemeine/projection-runtime-core';
import {
  edit,
  fixture,
  Order,
  orderBinding,
  orderSource,
  placements,
  Port,
  portBinding,
  portSource,
  register,
  sailingSource,
  scope,
  seed,
  turn
} from './greenfieldFixture';

describe.each(placements)('target-owned joined membership %s history=%s', (placement, history) => {
  test('PR #183 P2: missing X cannot remove C from Port P, but C can remove itself', async () => {
    const visit = jest.fn();
    const registration = register(placement, history, [
      {
        aggregate: Order,
        candidateSelectors: { clear: () => 'X' },
        handlers: {
          clear(draft, _event, context) {
            visit(draft?.id);
            context.unsubscribeFrom(Port, portBinding.aggregateId);
          }
        }
      },
      {
        aggregate: Port,
        handlers: {
          bump(draft) {
            if (draft) draft.count++;
          },
          leave(_draft, event, context) {
            context.unsubscribeFrom(Port, event.aggregateId);
          }
        }
      }
    ]);
    const f = fixture(placement, registration, {
      views: seed('C'),
      memberships: [{ ...scope, ...portBinding, targetDocumentIds: ['C'] }]
    });
    const order = turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['clear']);
    await f.completed(order);
    await f.completed(order);
    expect(visit.mock.calls).toEqual([['X'], ['X']]);
    expect(f.target('X')).toBeNull();
    expect(f.members(portBinding)).toEqual(['C']);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.store.inspectEngine().map(({ kind }) => kind)).toEqual(['members']);
    await f.completed(turn(portSource, 0, 'Port', portBinding.aggregateId, ['bump']));
    expect(f.target('C', portSource)).toMatchObject({ state: { count: 1 }, sequence: 0 });
    await f.completed(turn(portSource, 1, 'Port', portBinding.aggregateId, ['leave'], ['bump']));
    expect(f.target('C', portSource)).toMatchObject({ state: { count: 1 }, sequence: 1, version: { revision: 3 } });
    expect(f.members(portBinding)).toEqual([]);
    expect(f.store.inspectHistory()).toHaveLength(history ? 2 : 0);
  });

  test('plain join attachment shares one row and cannot exceed its existing set bound', async () => {
    const ids = Array.from({ length: MAX_JOIN_TARGETS }, (_, index) => `T${String(index).padStart(4, '0')}`);
    const handler = jest.fn();
    const registration = register(placement, history, [
      { aggregate: Order, handlers: {} },
      { aggregate: Port, handlers: { report: handler }, candidateSelectors: { report: () => 'Overflow' } }
    ]);
    const f = fixture(placement, registration, {
      views: seed(...ids),
      memberships: [
        { ...scope, ...orderBinding, targetDocumentIds: ids },
        { ...scope, ...portBinding, targetDocumentIds: ids }
      ]
    });
    expect(await f.process(edit(0, 'attach', 'Overflow'))).toMatchObject({ status: 'terminal' });
    expect(await f.process(turn(portSource, 0, 'Port', portBinding.aggregateId, ['report']))).toMatchObject({ status: 'terminal' });
    expect(f.members()).toEqual(ids);
    expect(f.members(portBinding)).toEqual(ids);
    expect(f.target('Overflow', sailingSource)).toBeNull();
    expect(handler).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });

  test('an ordinary sibling write cannot publish an absent nonmember’s unsubscribe', async () => {
    const registration = register(placement, history, [
      {
        aggregate: Order,
        candidateSelectors: { clear: () => ['X', 'E'] },
        handlers: {
          clear(draft, _event, context) {
            if (draft?.id === 'X') context.unsubscribeFrom(Port, portBinding.aggregateId);
            else if (draft) draft.count++;
          }
        }
      },
      { aggregate: Port, handlers: {} }
    ]);
    const f = fixture(placement, registration, {
      views: seed('C', 'E'),
      memberships: [{ ...scope, ...portBinding, targetDocumentIds: ['C'] }]
    });
    await f.completed(turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['clear']));
    expect(f.members(portBinding)).toEqual(['C']);
    expect(f.target('X')).toBeNull();
    expect(f.target('E')).toMatchObject({ state: { count: 1 }, sequence: 0 });
    expect(f.write.mock.lastCall?.[0].members).toEqual([]);
  });
});

type Assignment = { from?: string; to?: string; order?: boolean };
const Sailing = {
  aggregateType: 'Sailing',
  initialState: {},
  pure: { eventProjectors: { assign: (_draft: object, _event: { payload: Assignment }) => undefined } }
};
const Vessel = { aggregateType: 'Vessel', initialState: {}, pure: { eventProjectors: { report: () => undefined } } };
const MovingOrder = { ...Order, initialState: {}, pure: { eventProjectors: { move: () => undefined } } };
const vesselTurn = (source: string, id: string) => turn(source, 0, 'Vessel', id, ['report']);

function mixed(placement: (typeof placements)[number][0], history: boolean) {
  const definition = createProjection(scope.projectionName, (id) => ({ id, count: 0 }))
    .from(Sailing, {
      assign(_draft, { payload }, context) {
        if (payload.from) context.unsubscribeFrom(Vessel, payload.from);
        if (payload.to) context.subscribeTo(Vessel, payload.to);
        if (payload.order) context.subscribeTo(MovingOrder, orderBinding.aggregateId);
      }
    })
    .identity(({ payload }) => payload.targets as string[])
    .join(Vessel, {
      report: (draft) => {
        draft.count++;
      }
    })
    .join(MovingOrder, {
      move(draft, event, context) {
        if (draft.id === 'B') context.subscribeTo(MovingOrder, event.aggregateId);
        else context.unsubscribeFrom(MovingOrder, event.aggregateId);
      }
    })
    .joinRight(MovingOrder, { move: () => ['B', 'B'] })
    .deduplication({ strategy: placement })
    .build();
  return fixture(placement, { ...register(placement, history), definition });
}

describe.each(placements)('mixed public join routing %s history=%s', (placement, history) => {
  test('Order moves from A to missing B; both sailings can share a Vessel independently of Order', async () => {
    const f = mixed(placement, history);
    const assign = (sequence: number, targets: string[], to: string, from?: string, order?: boolean) =>
      turn(sailingSource, sequence, 'Sailing', 'Sailing1', ['assign', { targets, to, ...(from && { from }), ...(order && { order }) }]);
    await f.completed(assign(0, ['A'], 'V1', undefined, true));
    const movement = turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['move']);
    await f.completed(movement);
    expect(f.members()).toEqual(['B']);
    expect(f.target('B')).toMatchObject({ state: { id: 'B', count: 0 }, sequence: 0, version: { revision: 1 } });
    expect(f.target('A')).toMatchObject({ sequence: 0, version: { revision: 2 } });
    expect(f.write.mock.lastCall?.[0].views.map(({ targetDocumentId }) => targetDocumentId)).toEqual(['A', 'B']);
    await f.completed(assign(1, ['B'], 'V1'));
    const vessel1 = { ...Vessel, aggregateId: 'V1' };
    expect(f.members(vessel1)).toEqual(['A', 'B']);
    await f.completed(vesselTurn(portSource, 'V1'));
    await f.completed(assign(2, ['A'], 'V2', 'V1'));
    expect(f.members(vessel1)).toEqual(['B']);
    expect(f.members({ ...Vessel, aggregateId: 'V2' })).toEqual(['A']);
    await f.completed(assign(3, ['D'], 'V1', undefined, true));
    await f.completed(movement);
    expect(f.members()).toEqual(['B']);
    expect(f.members(vessel1)).toEqual(['B', 'D']);
    expect(f.write.mock.lastCall?.[0].views.map(({ targetDocumentId }) => targetDocumentId)).toEqual(['D']);
    expect(f.target('A', portSource)?.state).toEqual({ id: 'A', count: 1 });
    expect(f.target('B', portSource)?.state).toEqual({ id: 'B', count: 1 });
  });
});
