import { expect, jest, test } from '@jest/globals';
import { createAggregate, createEntity } from '@redemeine/aggregate';
import { createProjection, type ProjectionCommitDefinition, type ProjectionHandler } from '@redemeine/projection';
import { createInMemoryJoinedSourceCommitStore, InMemoryGreenfieldProjectionStore } from '../../projection-runtime-store-inmemory/src';
import {
  coordinator,
  fixtureOptions,
  joinedFixtureScope,
  orderId,
  snapshot,
  turn,
  type State
} from '../../projection-transport/integration/joinMembershipFixture';
import { createGreenfieldProjectionCommitCoordinator } from '../src';

const sourceId = '00000000-0000-4000-8000-000000000010';
const root = { aggregateType: 'Board', pure: { eventProjectors: {} } };
const order = { aggregateType: 'Order', pure: { eventProjectors: { 'changed.event': () => {} } } };
const builder = () =>
  createProjection<State>('boards', (id) => ({ id, visits: [] }))
    .from(root, {})
    .deduplication({ strategy: 'own_record' });

function nativeFixture(engine: 'indexed' | 'greenfield', definition: ProjectionCommitDefinition<State>) {
  if (engine === 'indexed') {
    const { store } = createInMemoryJoinedSourceCommitStore<State>(joinedFixtureScope);
    const options = fixtureOptions(store);
    return {
      process: coordinator({ ...options, definitions: [{ ...options.definitions[0]!, definition }] }).process,
      load: async (id: string) => (await snapshot(store, sourceId, [id])).targets[0]?.state ?? null
    };
  }
  const store = new InMemoryGreenfieldProjectionStore();
  return {
    process: createGreenfieldProjectionCommitCoordinator({
      store,
      definitions: [{ definition, generation: joinedFixtureScope.projectionGeneration }]
    }).process,
    load: (id: string) => store.inspectTarget({ ...joinedFixtureScope, sourceId, progressPlacement: 'own_record' }, id)?.state ?? null
  };
}

const visit =
  (alias: string): ProjectionHandler<State> =>
  (draft) => {
    draft.visits.push(alias);
  };

test.each(['indexed', 'greenfield'] as const)('%s uses a structural public handler and selector with no event registry', async (engine) => {
  const definition = builder()
    .join(order, { 'changed.event': visit('prefix-only') })
    .joinRight(order, { 'changed.event': () => 'chosen' })
    .build();
  const runtime = nativeFixture(engine, definition);
  expect(await runtime.process(turn(sourceId, 0, orderId, [['Order.changed.event']]))).toMatchObject({ status: 'completed' });
  expect(await runtime.load('chosen')).toEqual({ id: 'chosen', visits: ['prefix-only'] });
});

test.each(['indexed', 'greenfield'] as const)('%s persists effects of a non-enumerable primary handler', async (engine) => {
  const definition = builder().join(order, {}).joinRight(order, {}).build();
  const primary = jest.fn(visit('primary'));
  const handlers = Object.defineProperty({}, 'Board.changed.event', { value: primary });
  const runtime = nativeFixture(engine, { ...definition, fromStream: { aggregate: root, handlers } });
  expect(await runtime.process(turn(sourceId, 0, 'board', [['Board.changed.event']], 'Board'))).toMatchObject({ status: 'completed' });
  expect(await runtime.load('board')).toEqual({ id: 'board', visits: ['primary'] });
  expect(primary).toHaveBeenCalledTimes(1);
});

test.each(['indexed', 'greenfield'] as const)('%s snapshots hidden joined callbacks before alias fallback', async (engine) => {
  const definition = builder().join(order, {}).joinRight(order, {}).build();
  const joined = jest.fn(visit('joined'));
  const select = jest.fn(() => 'chosen');
  const readHandler = jest.fn(() => joined);
  const readSelector = jest.fn(() => select);
  const handlers = Object.defineProperty({ changed: visit('wrong') }, 'Order.changed.event', { get: readHandler });
  const candidateSelectors = Object.defineProperty({ changed: () => 'wrong' }, 'Order.changed.event', { get: readSelector });
  const runtime = nativeFixture(engine, { ...definition, joinStreams: [{ aggregate: order, handlers, candidateSelectors }] });
  readHandler.mockReturnValue(jest.fn(visit('drift')));
  readSelector.mockReturnValue(jest.fn(() => 'drift'));
  expect(await runtime.process(turn(sourceId, 0, orderId, [['Order.changed.event']]))).toMatchObject({ status: 'completed' });
  expect(await runtime.load('chosen')).toEqual({ id: 'chosen', visits: ['joined'] });
  expect(await runtime.load('wrong')).toBeNull();
  for (const callback of [readHandler, readSelector, joined, select]) expect(callback).toHaveBeenCalledTimes(1);
});

test.each(['indexed', 'greenfield'] as const)('%s retains a hidden selector for an enumerable joined handler', async (engine) => {
  const definition = builder().join(order, {}).joinRight(order, {}).build();
  const select = jest.fn(() => 'chosen');
  const candidateSelectors = Object.defineProperty({}, 'changed', { value: select });
  const runtime = nativeFixture(engine, {
    ...definition,
    joinStreams: [{ aggregate: order, handlers: { changed: visit('joined') }, candidateSelectors }]
  });
  expect(await runtime.process(turn(sourceId, 0, orderId, [['Order.changed.event']]))).toMatchObject({ status: 'completed' });
  expect(await runtime.load('chosen')).toEqual({ id: 'chosen', visits: ['joined'] });
  expect(select).toHaveBeenCalledTimes(1);
});

test.each(['indexed', 'greenfield'] as const)('%s invokes only the winning own selector and handler', async (engine) => {
  const definition = builder().join(order, {}).joinRight(order, {}).build();
  const chosen = jest.fn(function (this: unknown) {
    expect(this).toBeUndefined();
    return 'chosen';
  });
  const lower = jest.fn(() => 'wrong');
  let reads = 0;
  // An untyped definition can contain non-callable entries; they must not mask a callable alias.
  const handlers = {
    'Order.changed.event': true,
    'Order.changed': visit('suffix-only'),
    'changed.event': visit('prefix-only'),
    get changed() {
      const read = ++reads;
      return function (this: unknown, draft: State) {
        expect(this).toBeUndefined();
        draft.visits.push(`bare ${read}`);
      };
    }
  } as unknown as Record<string, ProjectionHandler<State>>;
  const runtime = nativeFixture(engine, {
    ...definition,
    joinStreams: [{ aggregate: order, handlers, candidateSelectors: { changed: chosen, 'changed.event': lower } }]
  });
  expect(await runtime.process(turn(sourceId, 0, orderId, [['Order.changed.event']]))).toMatchObject({ status: 'completed' });
  expect(await runtime.load('chosen')).toEqual({ id: 'chosen', visits: ['bare 1'] });
  expect(await runtime.load('wrong')).toBeNull();
  expect(chosen).toHaveBeenCalledTimes(1);
  expect(lower).not.toHaveBeenCalled();
  expect(reads).toBe(1);
});

test.each(['indexed', 'greenfield'] as const)('%s never falls through to another selector key or its prototype', async (engine) => {
  const definition = builder().join(order, {}).joinRight(order, {}).build();
  const inherited = jest.fn(() => 'inherited');
  const lower = jest.fn(() => 'wrong');
  const candidateSelectors = Object.assign(Object.create({ changed: inherited }), { 'changed.event': lower });
  const runtime = nativeFixture(engine, {
    ...definition,
    joinStreams: [
      {
        aggregate: order,
        handlers: { changed: visit('bare'), 'changed.event': visit('prefix-only') },
        candidateSelectors
      }
    ]
  });
  expect(await runtime.process(turn(sourceId, 0, orderId, [['Order.changed.event']]))).toMatchObject({ status: 'completed' });
  expect(await runtime.load('wrong')).toBeNull();
  expect(await runtime.load('inherited')).toBeNull();
  expect(inherited).not.toHaveBeenCalled();
  expect(lower).not.toHaveBeenCalled();
});

test.each(['indexed', 'greenfield'] as const)('%s consumes an emitted mounted wire from the public builder', async (engine) => {
  const line = createEntity<{ id: string; qty: number }, 'line'>('line')
    .events({
      qtyUpdated: (state, event: { payload: { id: string; qty: number } }) => {
        state.qty = event.payload.qty;
      }
    })
    .commands((emit) => ({ update: (_state, payload: { id: string; qty: number }) => emit.qtyUpdated(payload) }))
    .build();
  const source = createAggregate('Order', { lines: [{ id: 'l1', qty: 0 }] })
    .entityList('lines', line)
    .events({})
    .commands(() => ({}))
    .build();
  const payload = { id: 'l1', qty: 7 };
  const [emitted] = source.process(source.initialState, source.commandCreators.linesUpdate(payload));
  expect(emitted?.type).toBe('Order.line.qty_updated.event');
  const definition = builder()
    .join(source, {
      'lines:qtyUpdated': (draft, event) => {
        draft.visits.push(`mounted:${event.payload.qty}`);
      }
    })
    .joinRight(source, { 'lines:qtyUpdated': () => 'chosen' })
    .build();
  const runtime = nativeFixture(engine, definition);
  expect(emitted?.payload).toMatchObject(payload);
  expect(await runtime.process(turn(sourceId, 0, orderId, [[emitted!.type, payload]]))).toMatchObject({ status: 'completed' });
  expect(await runtime.load('chosen')).toEqual({ id: 'chosen', visits: ['mounted:7'] });
});
