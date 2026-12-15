import { expect, test } from '@jest/globals';
import { EventStoreCatchUpSubscription, type ProjectionEvent } from '../src';

class RecordingEventStoreReader {
  readonly calls: Array<{ sequence: number; limit: number }> = [];

  constructor(private readonly batches: readonly ProjectionEvent[][]) {}

  async readAfter(sequence: number, limit: number): Promise<readonly ProjectionEvent[]> {
    this.calls.push({ sequence, limit });
    return this.batches[this.calls.length - 1] ?? [];
  }
}

function event(sequence: number): ProjectionEvent {
  return {
    sequence,
    aggregateType: 'invoice',
    aggregateId: 'invoice-1',
    type: 'created',
    payload: {},
    timestamp: `2026-04-09T00:00:${String(sequence).padStart(2, '0')}.000Z`
  };
}

test('orders and bounds exclusive reads, resumes without overlap and keeps an empty cursor stable', async () => {
  const reader = new RecordingEventStoreReader([[event(5), event(4), event(3), event(2)], [event(4), event(5)], []]);
  const first = await new EventStoreCatchUpSubscription(reader).poll({ sequence: 2 }, 2);
  expect(first).toEqual({ events: [event(3), event(4)], nextCursor: { sequence: 4, timestamp: event(4).timestamp } });
  const restarted = new EventStoreCatchUpSubscription(reader);
  const next = await restarted.poll(first.nextCursor, 2);
  expect(next).toEqual({ events: [event(5)], nextCursor: { sequence: 5, timestamp: event(5).timestamp } });
  expect(await restarted.poll(next.nextCursor, 2)).toEqual({ events: [], nextCursor: next.nextCursor });
  expect(reader.calls).toEqual([2, 4, 5].map((sequence) => ({ sequence, limit: 2 })));
});
