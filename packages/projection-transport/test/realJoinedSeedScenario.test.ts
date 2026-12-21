import { expect, test } from '@jest/globals';
import { JOINED_AGGREGATE_ID, JOINED_AGGREGATE_TYPE, JOINED_TARGET, joinedDefinition } from '../integration/realJoinedSeedDefinition';

test('manual seed fixture routes the joined event to its own-record target', () => {
  const entry = joinedDefinition();
  expect(entry.definition.identity()).toBe(JOINED_TARGET);
  expect(entry.definition.deduplication.strategy).toBe('own_record');
  expect(entry.definition.joinStreams?.[0]?.aggregate.aggregateType).toBe(JOINED_AGGREGATE_TYPE);
  const state = { count: 10, seen: [] as number[] };
  entry.definition.joinStreams?.[0]?.handlers.Changed?.(state, {
    aggregateType: JOINED_AGGREGATE_TYPE,
    aggregateId: JOINED_AGGREGATE_ID,
    type: 'Changed',
    payload: { amount: 3 },
    sequence: 4,
    timestamp: new Date().toISOString()
  });
  expect(state).toEqual({ count: 13, seen: [3] });
});
