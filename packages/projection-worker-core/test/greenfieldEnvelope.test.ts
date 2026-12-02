import { describe, expect, jest, test } from '@jest/globals';
import { type ProjectionSourceCommit, validateProjectionGreenfieldSourceCommit } from '@redemeine/projection-runtime-core';
import { direct, fixture, placements, register, sailingSource, seed } from './greenfieldFixture';

function malformedEnvelopes() {
  const commit = direct(0, 'A');
  const event = commit.events[0];
  const inherited = Object.create(Object.defineProperties({}, Object.fromEntries(Object.entries(event).map(([field, value]) => [
    field, { get: () => value }
  ]))));
  // The valid-looking first event of a sparse commit cannot be accepted independently.
  const sparse = [event, { ...event, eventIndex: 1, streamVersion: event.streamVersion + 1 }];
  Reflect.deleteProperty(sparse, 1);
  const { payload: _payload, ...missingPayload } = event;
  const { commitId: _commitId, ...missingCommitId } = commit;
  return [
    ['prototype getters', { ...commit, events: [inherited] }],
    ['sparse events', { ...commit, events: sparse }],
    ['missing payload', { ...commit, events: [missingPayload] }],
    ['missing commit ID', missingCommitId],
    ['uncapturable payload', { ...commit, events: [{ ...event, payload: { target: () => 'A' } }] }],
    ['throwing getter', { ...commit, get streamId(): string { throw new Error('Bad input'); } }]
  ] as const;
}

describe.each(placements)('commit envelope %s history=%s', (placement, history) => {
  test('malformed public inputs resolve terminal before any callback, lookup or mutation', async () => {
    const reg = register(placement, history);
    const identity = jest.fn(reg.definition.identity);
    const initialize = jest.fn(reg.definition.initialState);
    const handle = jest.fn(reg.definition.fromStream.handlers.bump);
    const afterEach = jest.fn();
    reg.definition.identity = identity;
    reg.definition.initialState = initialize;
    reg.definition.fromStream.handlers.bump = handle;
    reg.definition.hooks = { afterEach };
    const f = fixture(placement, reg, { views: seed('A') });
    const initial = f.target('A', sailingSource);
    for (const [label, input] of malformedEnvelopes()) {
      expect({ label, outcome: await f.process(input as unknown as ProjectionSourceCommit) }).toEqual({
        label, outcome: { status: 'terminal', reason: expect.stringContaining('Invalid source commit'),
          processedSequences: [], definitions: [] }
      });
    }
    for (const mock of [identity, initialize, handle, afterEach, f.load, f.write]) expect(mock).not.toHaveBeenCalled();
    expect(f.target('A', sailingSource)).toEqual(initial);
    expect(f.store.inspectEngine()).toEqual([]);
    expect(f.store.inspectHistory()).toEqual([]);
  });

  test('admission can reuse one detached immutable capture across dispatch and replay', async () => {
    const f = fixture(placement, register(placement, history), { views: seed('A', 'B') });
    const original = direct(0, 'A');
    let payloadReads = 0;
    const input = {
      ...original, events: [{ ...original.events[0], get payload() {
        return payloadReads++ === 0 ? { target: ['A'] } : { target: ['B'] };
      } }]
    };
    const captured = validateProjectionGreenfieldSourceCommit(input);
    expect(captured.valid).toBe(true);
    if (!captured.valid) throw new Error('Admission rejected a valid envelope.');
    const again = validateProjectionGreenfieldSourceCommit(captured.value);
    expect(again.valid && again.value).toBe(captured.value);
    expect(Reflect.set(captured.value, 'commitSequence', 1)).toBe(false);
    expect(Reflect.set(captured.value.events[0], 'type', 'invalid')).toBe(false);
    expect(Reflect.set(captured.value.events[0].payload.target as object, 0, 'B')).toBe(false);
    await f.completed(captured.value);
    await f.completed(captured.value);
    expect(payloadReads).toBe(1);
    expect(f.target('A', sailingSource)).toMatchObject({ sequence: 0, state: { count: 1 } });
    expect(f.target('B', sailingSource)).not.toHaveProperty('sequence');
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.store.inspectHistory()).toHaveLength(Number(history));
  });

  test('public dispatch processes the exact capture it validates', async () => {
    const f = fixture(placement, register(placement, history), { views: seed('A', 'B') });
    const original = direct(0, 'A');
    let reads = 0;
    const event = { ...original.events[0], get payload() { return { target: reads++ === 0 ? 'A' : 'B' }; } };
    await f.completed({ ...original, events: [event] });
    expect(reads).toBe(1);
    expect(f.target('A', sailingSource)).toMatchObject({ sequence: 0, state: { count: 1 } });
    expect(f.target('B', sailingSource)).not.toHaveProperty('sequence');
    if (history) expect(f.store.inspectHistory()[0]?.targets.map(({ targetDocumentId }) => targetDocumentId)).toEqual(['A']);
  });
});
