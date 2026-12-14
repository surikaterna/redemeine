import type { Event } from '@redemeine/kernel';
import { afterEach, expect, jest, test } from '@jest/globals';
import { createAggregate } from '@redemeine/aggregate';
import { createProjection } from '@redemeine/projection';
import { InMemoryGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-inmemory';
import { createTestDepot } from '../src';

const source = createAggregate('Source', {})
  .events({ changed: (_state, _event: Event<Record<string, never>>) => {} })
  .commands((emit) => ({
    change: (_state, { count }: { id: string; count: number }) => Array.from({ length: count }, (_, index) => ({ ...emit.changed({}), metadata: { index } }))
  }))
  .build();
const change = (id: string, count = 1) => source.commandCreators.change({ id, count });
const view = createProjection('changes', () => ({ seen: [] as number[][] }))
  .from(source, {
    changed(state, event) {
      state.seen.push([event.sequence, Number(event.metadata?.index)]);
    }
  })
  .build();
const store = InMemoryGreenfieldProjectionStore.prototype;
afterEach(() => {
  jest.restoreAllMocks();
});

test('one complete write per nonempty command, stable per-source progress and detached identity reads', async () => {
  const writes = jest.spyOn(store, 'commitProjectionSourceCommit');
  const depot = createTestDepot({ aggregates: [source], projections: [view] });
  await expect(depot.projections.get(view, 'a')).resolves.toBeNull();
  await expect(depot.projections.get({ ...view }, 'a')).rejects.toThrow('not registered');
  await Promise.all([change('a', 2), change('b'), change('a', 0), change('a')].map(depot.dispatch));
  const plans = writes.mock.calls.map(([plan]) => plan);
  expect(plans.map((plan) => plan.commitSequence)).toEqual([1, 1, 2]);
  expect(plans[0]!.sourceId).toBe(plans[2]!.sourceId);
  expect(plans[0]!.sourceId).not.toBe(plans[1]!.sourceId);
  expect(new Set(plans.map((plan) => plan.commitId)).size).toBe(3);
  expect(plans[0]!.progressPlacement).toBe('in_document');
  expect(view.deduplication).toBeUndefined();
  const read = await depot.projections.get(view, 'a');
  read!.seen[0]![0] = 100;
  expect(await depot.projections.get(view, 'a')).toEqual({
    seen: [
      [1, 0],
      [2, 1],
      [3, 0]
    ]
  });
  expect(await depot.projections.get(view, 'b')).toEqual({ seen: [[1, 0]] });
  const other = createTestDepot({ aggregates: [source], projections: [view] });
  await expect(other.projections.get(view, 'a')).resolves.toBeNull();
});

const target = createAggregate('Target', {})
  .events({ attached: (_state, _event: Event<Record<string, never>>) => {} })
  .commands((emit) => ({ attach: (_state, _payload: { id: string }) => emit.attached({}) }))
  .build();

test.each(['own_record', 'in_document'] as const)('joined memberships with %s and overlapping aggregate IDs', async (strategy) => {
  const writes = jest.spyOn(store, 'commitProjectionSourceCommit');
  const joined = createProjection('joined', () => ({ count: 0 }))
    .from(target, {
      attached(_state, _event, context) {
        context.subscribeTo(source, 'a');
      }
    })
    .join(source, {
      changed(state, event, context) {
        state.count++;
        context.unsubscribeFrom(source, event.aggregateId);
      }
    })
    .deduplication({ strategy })
    .build();
  const depot = createTestDepot({ aggregates: [source, target], projections: [joined] });
  await depot.dispatch(change('a'));
  for (const id of ['a', 'b']) await depot.dispatch(target.commandCreators.attach({ id }));
  await depot.dispatch(change('a', 2));
  await depot.dispatch(change('a'));
  expect(writes.mock.calls.map(([plan]) => plan.progressPlacement)).toEqual([strategy, strategy, strategy]);
  expect(new Set(writes.mock.calls.map(([plan]) => plan.sourceId)).size).toBe(3);
  for (const id of ['a', 'b']) expect(await depot.projections.get(joined, id)).toEqual({ count: 1 });
});

test('joinRight combines stored members and duplicate candidates once per target', async () => {
  const joined = createProjection('mixed', () => ({ visits: 0 }))
    .from(target, {
      attached(_state, _event, context) {
        context.subscribeTo(source, 'one');
      }
    })
    .join(source, {
      changed(state) {
        state.visits++;
      }
    })
    .joinRight(source, { changed: () => ['a', 'b', 'b'] })
    .build();
  const depot = createTestDepot({ aggregates: [target, source], projections: [joined] });
  for (const id of ['a', 'c']) await depot.dispatch(target.commandCreators.attach({ id }));
  await depot.dispatch(change('one'));
  for (const id of ['a', 'b', 'c']) expect(await depot.projections.get(joined, id)).toEqual({ visits: 1 });
});

test('a failed projection rejects queued and later dispatches before Mirage can advance again', async () => {
  const fail = createProjection('fail', () => ({}))
    .from(source, {
      changed(_state, event) {
        if (event.sequence === 2) throw new Error('second failed');
      }
    })
    .build();
  const process = jest.fn(source.process);
  const depot = createTestDepot({ aggregates: [{ ...source, process }], projections: [view, fail] });
  const results = Promise.allSettled([depot.dispatch(change('a', 2)), depot.dispatch(change('b'))]);
  await depot.waitForIdle();
  expect((await results).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  await expect(depot.dispatch(change('c'))).rejects.toThrow('second failed');
  await expect(depot.projections.get(view, 'a')).rejects.toThrow('discard this depot');
  expect(process).toHaveBeenCalledTimes(1);
});

test.each(['retryable', 'terminal', 'unresolved'] as const)('stops after %s store outcome', async (status) => {
  const writes = jest.spyOn(store, 'commitProjectionSourceCommit').mockResolvedValueOnce({ status, reason: 'failed' });
  const depot = createTestDepot({ aggregates: [source], projections: [view] });
  await expect(depot.dispatch(change('a'))).rejects.toThrow(status);
  await expect(depot.dispatch(change('b'))).rejects.toThrow('discard this depot');
  expect(writes).toHaveBeenCalledTimes(1);
});

test('zero projections need no writes; a routing error does not poison the queue', async () => {
  const writes = jest.spyOn(store, 'commitProjectionSourceCommit');
  const depot = createTestDepot({ aggregates: [source] });
  await expect(depot.dispatch({ type: 'unknown', payload: {} })).rejects.toThrow('no aggregate');
  await depot.dispatch(change('a'));
  await depot.waitForIdle();
  expect(writes).not.toHaveBeenCalled();
});

test('rejects unsupported registrations without changing authored definitions', () => {
  const setup = (projection: typeof view) => createTestDepot({ aggregates: [source], projections: [projection] });
  expect(() => setup({ ...view, deduplication: { strategy: 'none', duplicateEffects: 'acknowledged', reason: 'test' } })).toThrow('deduplication');
  expect(() => setup({ ...view, joinInitializers: [{} as never] })).toThrow('seed readers');
  expect(() => setup({ ...view, subscriptions: [{ aggregate: source, aggregateId: 'a' }] })).toThrow('subscriptions');
  expect(() => createTestDepot({ aggregates: [source], projections: [view, view] })).toThrow('Duplicate');
});
