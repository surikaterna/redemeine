import { runInNewContext } from 'node:vm';
import { describe, expect, jest, test } from '@jest/globals';
import { type ProjectionJsonObject, type ProjectionSourceCommit, validateProjectionGreenfieldSourceCommit } from '@redemeine/projection-runtime-core';
import { direct, fixture, placements, register, sailingSource, seed } from './greenfieldFixture';

function malformedEnvelopes(observed: () => void) {
  const commit = direct(0, 'A');
  const event = commit.events[0];
  const inherited = Object.create(Object.defineProperties({}, Object.fromEntries(Object.entries(event).map(([field, value]) => [
    field, { get: () => { observed(); return value; } }
  ]))));
  const second = { ...event, eventIndex: 1, streamVersion: event.streamVersion + 1 };
  // The valid-looking first event of a sparse commit cannot be accepted independently.
  const sparse = [event, second];
  Reflect.deleteProperty(sparse, 1);
  const { payload: _payload, ...missingPayload } = event;
  const { commitId: _commitId, ...missingCommitId } = commit;
  return [
    ['prototype getters', { ...commit, events: [inherited] }],
    ['sparse events', { ...commit, events: sparse }],
    ['duplicate event IDs', { ...commit, events: [event, second] }],
    ['missing payload', { ...commit, events: [missingPayload] }],
    ['missing commit ID', missingCommitId],
    ['optional field set to undefined', { ...commit, headers: undefined }],
    ['commit getter', { ...commit, get streamId() { observed(); return commit.streamId; } }],
    ['event getter', { ...commit, events: [{ ...event, get payload() { observed(); return event.payload; } }] }],
    ['nonenumerable event field', { ...commit, events: [Object.defineProperty({ ...event }, 'type', { enumerable: false })] }],
    ['hidden own payload field', { ...commit, events: [{ ...event, payload: Object.defineProperty({ ...event.payload }, 'amount', { value: 7 }) }] }],
    ['array metadata', { ...commit, metadata: [] }],
    ['unsupported extra field', { ...commit, extra: new Map() }],
    ...malformedJson(observed).map(([label, bad], i) => [
      label, attachBadJson(commit, bad, i)
    ] as const)
  ] as const;
}

function malformedJson(observed: () => void) {
  class Amount {
    get amount() { observed(); return 7; }
  }
  class ArraySubclass extends Array {}
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const trap = () => { observed(); throw new Error('Proxy trap'); };
  return [
    ['nested class with prototype getter', new Amount()],
    ['hidden own field', Object.defineProperty({}, 'amount', { value: 7 })],
    ['nested accessor', { get amount() { observed(); return 7; } }],
    ['proxy', new Proxy({}, { ownKeys: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap, get: trap })],
    ['null-prototype record', Object.create(null)],
    ['sparse array', new Array(1)],
    ['array accessor', Object.defineProperty([0], 0, { get() { observed(); return 7; } })],
    ['nonenumerable array index', Object.defineProperty([0], 0, { enumerable: false })],
    ['array extra property', Object.assign([0], { extra: 'extra' })],
    ['array subclass', new ArraySubclass(0)],
    ['symbol key', { [Symbol('amount')]: 7 }],
    ['symbol value', Symbol('amount')],
    ['undefined value', undefined],
    ['function', () => 7],
    ['non-finite number', Infinity],
    ['NaN', NaN],
    ['bigint', 7n],
    ['date', new Date(0)],
    ['cycle', cycle]
  ] as const;
}

function attachBadJson(commit: ProjectionSourceCommit, bad: unknown, index: number): unknown {
  const event = commit.events[0];
  const envelope = { ...commit, events: [{ ...event }] };
  const nested = { object: { array: [0, bad] } };
  switch (index % 5) {
    case 0: return { ...envelope, events: [{ ...event, payload: { ...event.payload, nested } }] };
    case 1: return { ...envelope, headers: nested };
    case 2: return { ...envelope, metadata: nested };
    case 3: return { ...envelope, events: [{ ...event, headers: nested }] };
    default: return { ...envelope, events: [{ ...event, metadata: nested }] };
  }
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
    const observed = jest.fn();
    for (const [label, input] of malformedEnvelopes(observed)) {
      expect({ label, outcome: await f.process(input as unknown as ProjectionSourceCommit) }).toEqual({
        label, outcome: { status: 'terminal', reason: expect.stringContaining('Invalid source commit'),
          processedSequences: [], definitions: [] }
      });
    }
    for (const mock of [observed, identity, initialize, handle, afterEach, f.load, f.write]) expect(mock).not.toHaveBeenCalled();
    expect(f.target('A', sailingSource)).toEqual(initial);
    expect(f.store.inspectEngine()).toEqual([]);
    expect(f.store.inspectHistory()).toEqual([]);
  });

  test('admission can reuse one detached immutable capture across dispatch and replay', async () => {
    const f = fixture(placement, register(placement, history), { views: seed('A', 'B') });
    const original = direct(0, 'A');
    const shared = { target: ['A'], values: [null, true, false, 0, -0, '🪶', { key: 'value' }] };
    const protoKey = JSON.parse('{"__proto__":{"own":true}}') as ProjectionJsonObject;
    const input = {
      ...original, headers: { shared }, metadata: { protoKey },
      events: [{ ...original.events[0], payload: shared, headers: { shared }, metadata: { protoKey } }]
    };
    const captured = validateProjectionGreenfieldSourceCommit(input);
    expect(captured.valid).toBe(true);
    if (!captured.valid) throw new Error('Admission rejected a valid envelope.');
    const again = validateProjectionGreenfieldSourceCommit(captured.value);
    expect(again.valid && again.value).toBe(captured.value);
    const structuralTwin = validateProjectionGreenfieldSourceCommit({ ...captured.value });
    expect(structuralTwin.valid && structuralTwin.value).not.toBe(captured.value);
    expect(captured.value).toEqual(input);
    expect(Object.getPrototypeOf(captured.value.metadata?.protoKey)).toBe(Object.prototype);
    expect(Object.hasOwn(captured.value.metadata?.protoKey as object, '__proto__')).toBe(true);
    expect(captured.value.headers?.shared).toBe(captured.value.events[0].payload);
    expect(Object.isFrozen(captured.value.events[0].headers?.shared)).toBe(true);
    expect(Object.isFrozen(captured.value.events[0].payload.values)).toBe(true);
    expect(Reflect.set(captured.value, 'commitSequence', 1)).toBe(false);
    expect(Reflect.set(captured.value.events[0], 'type', 'invalid')).toBe(false);
    expect(Reflect.set(captured.value.events[0].payload.target as object, 0, 'B')).toBe(false);
    shared.target[0] = 'B';
    await f.completed(captured.value);
    await f.completed(captured.value);
    expect(f.target('A', sailingSource)).toMatchObject({ sequence: 0, state: { count: 1 } });
    expect(f.target('B', sailingSource)).not.toHaveProperty('sequence');
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.store.inspectHistory()).toHaveLength(Number(history));
  });

  test('public dispatch uses the captured nested data after the caller mutates the original', async () => {
    const registration = register(placement, history);
    registration.definition.fromStream.handlers.bump = (draft, event) => {
      if (draft) draft.count += (event.payload.nested as { numbers: number[] }).numbers[0]!;
    };
    const f = fixture(placement, registration, { views: seed('A', 'B') });
    const original = direct(0, 'A');
    const payload = { target: 'A', nested: { numbers: [7] } };
    const done = f.completed({ ...original, events: [{ ...original.events[0], payload }] });
    payload.target = 'B';
    payload.nested.numbers[0] = 900;
    await done;
    expect(f.target('A', sailingSource)).toMatchObject({ sequence: 0, state: { count: 7 } });
    expect(f.target('B', sailingSource)).not.toHaveProperty('sequence');
    if (history) expect(f.store.inspectHistory()[0]?.targets.map(({ targetDocumentId }) => targetDocumentId)).toEqual(['A']);
  });
});

test('capture permits plain records and arrays from another realm', () => {
  const raw = JSON.stringify(direct(0, ['A']));
  const input: unknown = runInNewContext('JSON.parse(raw)', { raw });
  const result = validateProjectionGreenfieldSourceCommit(input);
  expect(result.valid).toBe(true);
  if (!result.valid) throw new Error('Rejected a JSON envelope from another realm.');
  expect(result.value).toEqual(JSON.parse(raw));
  expect(Object.getPrototypeOf(result.value)).toBe(Object.prototype);
  expect(Object.getPrototypeOf(result.value.events)).toBe(Array.prototype);
});

test('capture traverses deep shared JSON without recursion or expanding aliases', () => {
  let nested: ProjectionJsonObject = { value: 'end' };
  for (let depth = 0; depth < 4_000; depth++) nested = { left: nested, right: nested };
  const result = validateProjectionGreenfieldSourceCommit({ ...direct(0, 'A'), metadata: nested });
  expect(result.valid).toBe(true);
  if (!result.valid) throw new Error('Rejected finite, acyclic JSON data.');
  let cursor = result.value.metadata!;
  for (let depth = 0; depth < 4_000; depth++) {
    if (cursor.left !== cursor.right || !Object.isFrozen(cursor)) throw new Error(`Lost capture invariants at depth ${depth}.`);
    cursor = cursor.left as ProjectionJsonObject;
  }
  expect(cursor).toEqual({ value: 'end' });
});
