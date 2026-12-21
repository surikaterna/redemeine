import { expect, jest, test } from '@jest/globals';
import { joinInitializer } from '@redemeine/projection';
import { bindJoinSeedReader } from '../src/joinSeedReaders';
import { JoinSeedTurn } from '../src/joinSeedTurn';

test('all seed suspensions share the deadline measured from the start of the turn', async () => {
  jest.useFakeTimers();
  try {
    const binding = joinInitializer({ aggregateType: 'Order', initialState: { value: 0 } }, { from: 'snapshot' });
    let cancelled = false;
    const reader = bindJoinSeedReader(binding, {
      seedGeneration: 'one',
      policy: 'bestEffort',
      async readOne(id, signal) {
        signal.addEventListener('abort', () => {
          cancelled = true;
        });
        if (id === 'two') return new Promise(() => {});
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        return {
          state: { value: 1 },
          provenance: {
            aggregateType: 'Order',
            aggregateId: id,
            documentId: id,
            from: 'snapshot',
            seedName: 'Order',
            seedGeneration: 'one',
            position: { kind: 'unknown' }
          }
        };
      }
    });
    const turn = new JoinSeedTurn([reader], performance.now());
    await jest.advanceTimersByTimeAsync(1_000); // routing/discovery
    const first = turn.load([{ key: 'one', aggregateId: 'one', reader }]);
    await jest.advanceTimersByTimeAsync(3_000);
    await expect(first).resolves.toBeUndefined();
    const second = turn.load([{ key: 'two', aggregateId: 'two', reader }]);
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(second).resolves.toMatchObject({ status: 'transient' });
    expect(cancelled).toBe(true);
    expect([...turn.loaded.keys()]).toEqual(['one']);
  } finally {
    jest.useRealTimers();
  }
});

test('a prospective overflow neither calls the provider nor refunds already consumed reads', async () => {
  const binding = joinInitializer({ aggregateType: 'Order', initialState: { value: 0 } }, { from: 'snapshot' });
  const readOne = jest.fn(async (id: string) => ({
    state: { value: 1 },
    provenance: {
      aggregateType: 'Order',
      aggregateId: id,
      documentId: id,
      from: 'snapshot' as const,
      seedName: 'Order',
      seedGeneration: 'one',
      position: { kind: 'unknown' as const }
    }
  }));
  const reader = bindJoinSeedReader(binding, { seedGeneration: 'one', policy: 'bestEffort', readOne });
  const turn = new JoinSeedTurn([reader], performance.now());
  const inputs = Array.from({ length: 65 }, (_, index) => ({ key: `${index}`, aggregateId: `${index}`, reader }));
  await expect(turn.load(inputs.slice(0, 1))).resolves.toBeUndefined();
  await expect(turn.load(inputs.slice(1))).resolves.toMatchObject({ status: 'terminal', reason: 'Join seed read count exceeds capacity.' });
  expect(readOne).toHaveBeenCalledTimes(1);
  await expect(turn.load(inputs.slice(1, 64))).resolves.toBeUndefined();
  await expect(turn.load(inputs.slice(64))).resolves.toMatchObject({ status: 'terminal', reason: 'Join seed read count exceeds capacity.' });
  expect(readOne).toHaveBeenCalledTimes(64);
});

test('turn byte limit charges detached successes and rejects overflow before caching it', async () => {
  const binding = joinInitializer({ aggregateType: 'Order', initialState: { text: '' } }, { from: 'snapshot' });
  const state = { text: 'x'.repeat(1_000_000) };
  const reader = bindJoinSeedReader(binding, {
    seedGeneration: 'one',
    policy: 'bestEffort',
    async readOne(id) {
      return {
        state,
        provenance: {
          aggregateType: 'Order',
          aggregateId: id,
          documentId: id,
          from: 'snapshot',
          seedName: 'Order',
          seedGeneration: 'one',
          position: { kind: 'unknown' }
        }
      };
    }
  });
  const turn = new JoinSeedTurn([reader], performance.now());
  const inputs = Array.from({ length: 9 }, (_, i) => ({ key: `${i}`, aggregateId: `${i}`, reader }));
  await expect(turn.load(inputs.slice(0, 8))).resolves.toBeUndefined();
  await expect(turn.load(inputs.slice(8))).resolves.toEqual({ status: 'terminal', reason: 'Join seed turn bytes exceed capacity.' });
  expect(turn.loaded.size).toBe(8);
  expect(turn.loaded.get('0')?.state).not.toBe(state);
  expect(turn.loaded.has('8')).toBe(false);
});

test('proof from a different triggering stream is terminal and is not cached', async () => {
  const binding = joinInitializer({ aggregateType: 'Order', initialState: { value: 0 } }, { from: 'snapshot' });
  const reader = bindJoinSeedReader(binding, {
    seedGeneration: 'one',
    policy: 'proven',
    async readOne(id) {
      return {
        state: { value: 1 },
        provenance: {
          aggregateType: 'Order',
          aggregateId: id,
          documentId: id,
          from: 'snapshot',
          seedName: 'Order',
          seedGeneration: 'one',
          position: { kind: 'throughCommit', streamId: '00000000-0000-4000-8000-000000000001', commitSequence: 0 }
        }
      };
    }
  });
  const turn = new JoinSeedTurn([reader], performance.now());
  const input = { key: 'one', aggregateId: 'one', reader, expectedStreamId: '00000000-0000-4000-8000-000000000002' };
  await expect(turn.load([input])).resolves.toEqual({ status: 'terminal', reason: 'Join seed proof does not refer to the triggering aggregate stream.' });
  expect(turn.loaded.size).toBe(0);
});
