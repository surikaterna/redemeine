import { describe, expect, test } from '@jest/globals';
import { createProjection } from '@redemeine/projection';
import {
  MAX_JOIN_TARGETS,
  MAX_JOIN_TURN_KEYS,
  ProjectionJoinMembershipResultCapacityError,
  selectJoinTargets,
  type ProjectionEvent
} from '@redemeine/projection-runtime-core';
import { createInMemoryJoinedSourceCommitStore } from '../../projection-runtime-store-inmemory/src';
import { joinedFixtureScope, orderId, snapshot, type State } from '../../projection-transport/integration/joinMembershipFixture';
import { fenceRequest, seedIds } from '../../projection-transport/integration/joinFenceWriteBudget';
import { applyFixtureTurn } from '../../projection-transport/integration/witnessFixtureTurn';

const makeStore = () => createInMemoryJoinedSourceCommitStore<State>(joinedFixtureScope);

const source = '00000000-0000-4000-8000-000000000010';
const root = { aggregateType: 'Board', initialState: {}, pure: { eventProjectors: {} } };
const order = {
  aggregateType: 'Order',
  types: { events: { add: 'wire.added' as const } },
  pure: {
    eventProjectors: {
      add: (_state: unknown, _event: { payload: { target: string } }) => {}
    }
  }
};
const event: ProjectionEvent = {
  aggregateType: 'Order',
  aggregateId: orderId,
  type: 'wire.added',
  sequence: 0,
  timestamp: '2026-11-19T00:00:00.000Z',
  payload: { target: 'B' }
};

describe('public join builder', () => {
  test('normalizes aliases and copies selectors', () => {
    const selectors = { add: (e: { payload: { target: string } }) => e.payload.target };
    const projection = createProjection<State>('boards', (id) => ({ id, visits: [] }))
      .deduplication({ strategy: 'own_record' })
      .from(root, {})
      .joinRight(order, selectors)
      .join(order, {
        add(draft, e, ctx) {
          if (e.payload.target !== draft.id) return;
          ctx.subscribeTo(order, e.aggregateId);
        }
      })
      .build();
    selectors.add = () => 'changed';
    expect(Object.isFrozen(projection.joinStreams?.[0]?.candidateSelectors)).toBe(true);
    expect(selectJoinTargets(event, [], projection.joinStreams?.[0]?.candidateSelectors?.['wire.added'])).toEqual(['B']);
  });

  test('refuses selectors without corresponding joined handlers', () => {
    expect(() =>
      createProjection<State>('boards', (id) => ({ id, visits: [] }))
        .from(root, {})
        .joinRight(order, { add: () => 'A' })
        .join(order, {})
        .build()
    ).toThrow(/matching handlers/);
  });
});

test('shared routing validates candidate values and isolates the handler event', () => {
  expect(
    selectJoinTargets(event, ['A', 'B'], (copy) => {
      copy.payload.target = 'C';
      return ['B', 'C', 'B'];
    })
  ).toEqual(['A', 'B', 'C']);
  expect(event.payload.target).toBe('B');
  // @ts-expect-error Exercise the runtime guard for untyped consumers.
  expect(() => selectJoinTargets(event, [], async () => 'B')).toThrow(/synchronous/);
  expect(() => selectJoinTargets(event, [], () => ['', 'B'])).toThrow(/candidate ID/);
  expect(() => selectJoinTargets(event, [], () => 'x'.repeat(1024 * 1024))).toThrow(/bytes/);
});

test('overlong selector arrays fail on length without walking entries', () => {
  const oversized = new Proxy(Array<string>(MAX_JOIN_TURN_KEYS + 1), {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) throw new Error('Oversized raw selector entry was read.');
      return Reflect.get(target, key, receiver);
    }
  });
  expect(() => selectJoinTargets(event, [], () => oversized)).toThrow(/turn routing exceeds capacity/);
});

test('charges repeated target IDs in different rows to one in-memory snapshot budget', async () => {
  const { store } = makeStore();
  const exact = fenceRequest(Array.from({ length: MAX_JOIN_TURN_KEYS / MAX_JOIN_TARGETS }, () => seedIds));
  const extra = fenceRequest([seedIds.slice(0, 1)], 'extra');
  expect((await applyFixtureTurn(store, exact)).status).toBe('committed');
  expect((await applyFixtureTurn(store, extra)).status).toBe('committed');
  const links = exact.joinMembershipFences!.map(({ aggregateType, aggregateId }) => ({ aggregateType, aggregateId }));
  expect((await snapshot(store, source, [], links)).joinMemberships).toHaveLength(links.length);
  await expect(snapshot(store, source, [], [...links, { aggregateType: 'Order', aggregateId: 'extra-0' }])).rejects.toThrow(
    ProjectionJoinMembershipResultCapacityError
  );
});
