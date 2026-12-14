import type { CommandStartedEvent, CommandSucceededEvent } from 'mongodb';
import { Execution } from '../integration/backlog/execution';
import { fold, workload } from '../integration/backlog/workload';

test('two outstanding view updates, reversed completion, ordered settlement and exact tails', () => {
  const execution = new Execution(false, 1);
  const ids = new Map(['a', 'b'].map((id) => [`views:${id}`, [{ id, marker: 'sourceProgress.s', sequence: 1, ordinal: 1 }]] as const));
  const fail = jest.fn();
  const tap = execution.observers(new Map([...ids].map(([key, rows]) => [key, [...rows]])), fail);
  const update = (id: string, requestId: number) =>
    tap.started!({
      requestId,
      command: { update: 'views', updates: [{ q: { _id: id, revision: 1 }, u: { $set: { 'sourceProgress.s': 1, state: { amendments: 1 } } } }] }
    } as CommandStartedEvent);
  const reply = (requestId: number) => tap.succeeded!({ requestId } as CommandSucceededEvent);
  const clock = jest.spyOn(performance, 'now');
  try {
    update('a', 1);
    execution.enable();
    execution.begin('views:a', 5);
    execution.begin('views:b', 6);
    update('a', 2);
    update('b', 3);
    clock.mockReturnValueOnce(9);
    reply(3);
    clock.mockReturnValueOnce(15);
    reply(2);
    expect(fail).not.toHaveBeenCalled();
    execution.settle('a', 4, 16);
    execution.settle('b', 5, 17);
    expect(execution.report(2)).toMatchObject({
      execution: {
        peakContexts: 2,
        peakOutstandingViewUpdates: 2,
        overlappingUpdates: 1,
        adjacentCompletionReversalsAtAck: 1,
        executionMs: { p50: 3, p99: 10 },
        executionToAckMs: { p50: 1, p99: 8 }
      }
    });
  } finally {
    clock.mockRestore();
  }
});

test('missing, overlapping and partial executions fail closed', () => {
  const execution = new Execution(false, 2);
  execution.enable();
  execution.begin('a', 1);
  expect(() => execution.begin('a', 2)).toThrow();
  execution.finish('a', '1', 3);
  expect(() => execution.settle('1', 0, 4)).toThrow('Missing execution');
  expect(() => execution.report(1)).toThrow();
});

test.each(['hot', 'disjoint', 'shared'] as const)('stable %s bytes and independent serial fold with uneven lanes', (shape) => {
  const plan = workload(shape, 103);
  expect(plan.bodySha256).toBe(workload(shape, 103).bodySha256);
  const docs = fold(plan.lanes);
  expect(docs.length).toBe(shape === 'disjoint' ? 51 : 2);
  for (const row of docs) {
    const events = plan.commits.filter((commit) => commit.events[0]!.aggregateId === row._id);
    expect(row.state.amendments).toBe(events.length);
    expect(row.revision).toBe(events.length + 1);
    expect(Object.keys(row.sourceProgress ?? {})).toHaveLength(new Set(events.map((commit) => commit.streamId)).size);
  }
});
