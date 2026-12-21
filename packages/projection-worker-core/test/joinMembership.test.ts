import { describe, expect, jest, test } from '@jest/globals';
import { createProjection, inherit } from '@redemeine/projection';
import {
  MAX_JOIN_TARGETS,
  MAX_JOIN_TURN_KEYS,
  ProjectionJoinMembershipResultCapacityError,
  selectJoinTargets,
  type ProjectionEvent
} from '@redemeine/projection-runtime-core';
import { createInMemoryJoinedSourceCommitStore, InMemoryGreenfieldProjectionStore } from '../../projection-runtime-store-inmemory/src';
import { joinedFixtureScope, orderId, turn, snapshot, type State } from '../../projection-transport/integration/joinMembershipFixture';
import { fenceRequest, seedIds } from '../../projection-transport/integration/joinFenceWriteBudget';
import { applyFixtureTurn } from '../../projection-transport/integration/witnessFixtureTurn';
import { createGreenfieldProjectionCommitCoordinator } from '../src';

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

function oneShotThenable(onRead: () => void, onRejection: () => void, adopt: boolean) {
  let seen = false;
  const result = {
    // biome-ignore lint/suspicious/noThenProperty: The getter is callable only on its first observation.
    get then() {
      onRead();
      if (seen) return undefined;
      seen = true;
      return function (this: unknown, resolve: (value: unknown) => void, reject: (error: Error) => void) {
        expect(this).toBe(result);
        queueMicrotask(() => {
          onRejection();
          const error = new Error('late thenable rejection');
          if (adopt) resolve(Promise.reject(error));
          else reject(error);
        });
      };
    }
  };
  return result;
}

async function expectComposedRejection(recording: boolean, pending: 'extension' | 'inherited' | 'bare' | 'hook', kind: 'thenable' | 'promise' | 'adoption') {
  const store = new InMemoryGreenfieldProjectionStore();
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  const late = jest.fn();
  const onRead = jest.fn();
  const invalid = () =>
    kind !== 'promise'
      ? oneShotThenable(onRead, late, kind === 'adoption')
      : Promise.resolve().then(() => {
          late();
          throw new Error('late promise rejection');
        });
  const afterEach = jest.fn(() => (pending === 'hook' ? invalid() : undefined));
  const before = jest.fn((draft: State) => {
    draft.visits.push('inherited');
    return pending === 'inherited' || pending === 'bare' ? invalid() : undefined;
  });
  const after = jest.fn((draft: State) => {
    expect(draft.visits).toEqual(['inherited']);
    return pending === 'extension' ? invalid() : undefined;
  });
  const board = { ...root, initialState: { id: '', visits: [] }, applyToDraft: before, pure: { eventProjectors: { direct() {} } } };
  const projection = createProjection('boards')
    .mirror(board, { direct: pending === 'bare' ? inherit : inherit.extend(after) })
    .join(order, { add() {} })
    .joinRight(order, {})
    .hooks({ afterEach })
    .deduplication({ strategy: 'own_record' })
    .buildCommitDefinition();
  const input = turn(source, 0, 'B', [['direct']], 'Board');
  const definitions = [{ generation: 'g1', definition: projection, ...(recording ? { projectionChanges: 'views' } : {}) }];
  const runtime = createGreenfieldProjectionCommitCoordinator({ store, definitions });
  expect(await runtime.process(input)).toMatchObject({
    status: 'terminal',
    reason: `Projection ${pending === 'hook' ? 'afterEach' : 'handler'} must be synchronous.`
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(before).toHaveBeenCalledTimes(1);
  expect(after).toHaveBeenCalledTimes(pending === 'extension' || pending === 'hook' ? 1 : 0);
  expect(onRead).toHaveBeenCalledTimes(kind === 'promise' ? 0 : 1);
  expect(late).toHaveBeenCalledTimes(1);
  expect(afterEach).toHaveBeenCalledTimes(pending === 'hook' ? 1 : 0);
  expect(write).not.toHaveBeenCalled();
  expect(store.inspectHistory()).toEqual([]);
}

describe.each([true, false])('recording=%s', (recording) => {
  test.each([
    ['inherited', 'thenable'],
    ['extension', 'thenable'],
    ['bare', 'thenable'],
    ['inherited', 'promise'],
    ['extension', 'promise'],
    ['inherited', 'adoption'],
    ['extension', 'adoption'],
    ['hook', 'adoption']
  ] as const)('rejects invalid %s result (%s) without persistence or escaped rejection', (pending, kind) => expectComposedRejection(recording, pending, kind));
});

test.each(['async', 'thenable'])('closes joined context before a late %s callback', async (kind) => {
  const store = new InMemoryGreenfieldProjectionStore();
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  const afterEach = jest.fn();
  const late = jest.fn();
  const definition = createProjection('boards', (id): State => ({ id, visits: [] }))
    .from(root, {})
    .join(order, {
      add(draft, event, context) {
        draft.visits.push('not persisted');
        const attach = () => context.subscribeTo(order, event.aggregateId);
        const resumed = () => {
          expect(attach).toThrow('Projection handler context is closed.');
          late();
        };
        if (kind === 'async') return Promise.resolve().then(resumed);
        attach();
        return oneShotThenable(jest.fn(), resumed, false);
      }
    })
    .joinRight(order, { add: (event) => event.payload.target })
    .hooks({ afterEach })
    .deduplication({ strategy: 'own_record' })
    .buildCommitDefinition();
  const runtime = createGreenfieldProjectionCommitCoordinator({ store, definitions: [{ generation: 'g1', definition }] });
  const input = turn(source, 0, orderId, [['wire.added', { target: 'B' }]]);
  expect(await runtime.process(input)).toMatchObject({ status: 'terminal', reason: 'Projection handler must be synchronous.' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(late).toHaveBeenCalledTimes(1);
  expect(afterEach).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});
