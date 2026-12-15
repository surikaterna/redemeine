import { expect, jest, test } from '@jest/globals';
import { createAggregate } from '@redemeine/aggregate';
import type { Event } from '@redemeine/kernel';
import { createProjection } from '@redemeine/projection';
import { createTestDepot } from '../src';

type Mode = 'valid' | 'reject' | 'partial' | 'first';
const counter = createAggregate('Counter', { n: 0 })
  .events({
    added(state, event: Event<{ bad: boolean; prior: number }>) {
      if (event.payload.bad) throw new Error('apply failed');
      state.n++;
    }
  })
  .commands((emit) => ({
    add(state, { mode }: { id: string; mode: Mode }) {
      if (mode === 'reject') throw new Error('decision rejected');
      const first = emit.added({ prior: state.n, bad: mode === 'first' });
      return mode === 'partial' ? [first, emit.added({ prior: state.n, bad: true })] : [first];
    }
  }))
  .build();
const add = (mode: Mode, id = 'a') => counter.commandCreators.add({ id, mode });
const view = createProjection('counts', () => ({ visits: [] as number[][] }))
  .from(counter, {
    added(state, event) {
      state.visits.push([event.payload.prior, event.sequence]);
    }
  })
  .build();

test.each(['partial', 'first'] as const)('a %s application failure stops queued and later commands even with prior success', async (mode) => {
  const process = jest.fn(counter.process);
  const depot = createTestDepot({ aggregates: [{ ...counter, process }], projections: [view] });
  await depot.dispatch(add('valid'));
  const prior = await depot.projections.get(view, 'a');
  expect(prior).toEqual({ visits: [[0, 1]] });
  const outcomes = Promise.allSettled([depot.dispatch(add(mode)), depot.dispatch(add('valid'))]);
  await depot.waitForIdle();
  expect(await outcomes).toMatchObject([
    { status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('apply failed') }) },
    { status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('discard this depot') }) }
  ]);
  await expect(depot.dispatch(add('valid', 'b'))).rejects.toThrow('discard this depot');
  await expect(depot.projections.get(view, 'a')).rejects.toThrow('discard this depot');
  await expect(depot.waitForIdle()).resolves.toBeUndefined();
  expect(process).toHaveBeenCalledTimes(2);
  expect(prior).toEqual({ visits: [[0, 1]] });
});

test('clean decision rejection preserves prior state and does not consume a version', async () => {
  const depot = createTestDepot({ aggregates: [counter], projections: [view] });
  await depot.dispatch(add('valid'));
  const rejected = depot.dispatch(add('reject'));
  const queued = depot.dispatch(add('valid'));
  await expect(rejected).rejects.toThrow('decision rejected');
  await depot.waitForIdle();
  await queued;
  await depot.dispatch(add('valid'));
  expect(await depot.projections.get(view, 'a')).toEqual({
    visits: [
      [0, 1],
      [1, 2],
      [2, 3]
    ]
  });
});

test('failed event inspection after application cannot be mistaken for an empty batch', async () => {
  const process = jest.fn((...args: Parameters<typeof counter.process>) =>
    counter.process(...args).map((event) => ({ ...event, metadata: { uncloneable: () => {} } }))
  );
  const depot = createTestDepot({ aggregates: [{ ...counter, process }], projections: [view] });
  await expect(depot.dispatch(add('valid'))).rejects.toThrow('projection failed');
  await expect(depot.dispatch(add('valid'))).rejects.toThrow('discard this depot');
  await expect(depot.projections.get(view, 'a')).rejects.toThrow('discard this depot');
  expect(process).toHaveBeenCalledTimes(1);
});

test('a late hook failure also invalidates a depot without projections', async () => {
  const hooks = {
    ...counter.hooks,
    onEventApplied() {
      throw new Error('hook failed');
    }
  };
  const depot = createTestDepot({ aggregates: [{ ...counter, hooks }] });
  await expect(depot.dispatch(add('valid'))).rejects.toThrow('hook failed');
  await expect(depot.dispatch(add('valid'))).rejects.toThrow('discard this depot');
  await depot.waitForIdle();
});

test('unmatched primary events neither create a view nor run afterEach', async () => {
  const afterEach = jest.fn(() => {});
  const unmatched = createProjection('unmatched', () => ({ seen: 0 }))
    .from(counter, {})
    .hooks({ afterEach })
    .build();
  const depot = createTestDepot({ aggregates: [counter], projections: [unmatched] });
  await depot.dispatch(add('valid'));
  expect(await depot.projections.get(unmatched, 'a')).toBeNull();
  expect(afterEach).not.toHaveBeenCalled();
});
