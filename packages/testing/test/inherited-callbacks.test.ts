import { randomUUID } from 'node:crypto';
import { afterEach, expect, jest, test } from '@jest/globals';
import { createAggregate } from '@redemeine/aggregate';
import { createProjection, inherit } from '@redemeine/projection';
import { InMemoryGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-inmemory';
import { createGreenfieldProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import { createTestDepot, testProjection } from '../src';

const order = createAggregate('Order', {})
  .events({ changed: (_state, _event: { payload: Record<string, never> }) => {} })
  .commands((emit) => ({ change: (_state, _payload: { id: string }) => emit.changed({}) }))
  .build();
const event = { type: 'Order.changed.event', aggregateType: 'Order', aggregateId: 'x', payload: {}, sequence: 1, timestamp: '2026-01-01T00:00:00Z' };
const invalid = [
  [
    'generator',
    function* () {
      yield 1;
    }
  ],
  [
    'async generator',
    async function* () {
      yield 1;
    }
  ],
  [
    'wrapped generator',
    () =>
      (function* () {
        yield 1;
      })()
  ],
  ['rejected promise', () => Promise.reject(new Error('failed'))]
] as const;

afterEach(() => {
  jest.restoreAllMocks();
});

const inherited = [
  ...invalid,
  [
    'tagged generator',
    () =>
      Object.defineProperty(
        (function* () {
          yield 1;
        })(),
        Symbol.toStringTag,
        { value: 'Changes' }
      )
  ],
  [
    'tagged async generator',
    () =>
      Object.defineProperty(
        (async function* () {
          yield 1;
        })(),
        Symbol.toStringTag,
        { value: 'Changes' }
      )
  ]
] as const;

test.each(inherited)('inherit.extend stops before the extension on an inherited %s', async (_, applyToDraft) => {
  const source = { aggregateType: 'Order', initialState: { count: 0 }, pure: { eventProjectors: { changed() {} } }, applyToDraft };
  const after = jest.fn<() => void>();
  const definition = createProjection('counts')
    .mirror(source, { changed: inherit.extend(after) })
    .deduplication({ strategy: 'own_record' })
    .build();
  const writes = jest.spyOn(InMemoryGreenfieldProjectionStore.prototype, 'commitProjectionSourceCommit');
  const store = new InMemoryGreenfieldProjectionStore();
  const definitions = [{ generation: 'g1', definition, projectionChanges: 'changes' }];
  const coordinator = createGreenfieldProjectionCommitCoordinator({ store, definitions });
  const result = await coordinator.process({
    streamId: randomUUID(),
    commitId: randomUUID(),
    commitSequence: 0,
    events: [{ ...event, eventId: randomUUID(), eventIndex: 0, streamVersion: 1 }]
  });
  expect(result).toMatchObject({ status: 'terminal', processedSequences: [], reason: 'Projection handler must be synchronous.' });
  expect(store.inspectHistory()).toEqual([]);
  expect(store.inspectEngine()).toEqual([]);
  const fixture = testProjection(definition);
  expect(() => fixture.applyEvent(event)).toThrow('Projection handler must be synchronous.');
  expect(fixture.getState()).toEqual({ count: 0 });
  const depot = createTestDepot({ aggregates: [order], projections: [definition] });
  await expect(depot.dispatch(order.commandCreators.change({ id: 'x' }))).rejects.toThrow('Projection handler must be synchronous.');
  expect(writes).not.toHaveBeenCalled();
  expect(after).not.toHaveBeenCalled();
});

test.each([
  ...invalid,
  [
    'async factory',
    async () => {
      throw new Error('failed');
    }
  ] as const
])('fixture rejects an initialState %s', (_, initialState) => {
  expect(() => testProjection<unknown>({ initialState, fromStream: { aggregate: order, handlers: {} } })).toThrow(
    'Projection initialState must be synchronous.'
  );
});

test('fixture observes a factory continuation once with its original receiver', async () => {
  const then = jest.fn(function (this: unknown, _resolve: unknown, reject: (error: Error) => void) {
    reject(new Error('failed'));
  });
  const get = jest.fn(() => then);
  const state = Object.defineProperty({}, 'then', { get });
  expect(() => testProjection({ initialState: () => state, fromStream: { aggregate: order, handlers: {} } })).toThrow(
    'Projection initialState must be synchronous.'
  );
  await Promise.resolve();
  expect(get).toHaveBeenCalledTimes(1);
  expect(then.mock.contexts).toEqual([state]);
});
