import { authoritativeMongoEdits } from '../src/store/authoritativeMongoEdits';
import { compileMongoStateDelta, formatMongoStateUpdate, type MongoStateEdit } from '../src/store/mongoStateDelta';
import { planSourceDocumentWrite } from '../src/store/sourceCommitDelta';

const original = { nested: { first: 1, last: 2 }, items: ['a', 'b', 'c'] };
const replace = (path: string, value: unknown): MongoStateEdit => ({ op: 'replace', path, value });

test.each([
  ['invalid-pointer', [replace('/bad~2key', 1)]],
  ['invalid-pointer', [replace('/__proto__', 1)]],
  ['undefined-value', [replace('/nested/first', undefined)]],
  ['root-edit', [replace('', { items: [] })]],
  ['unsafe-path', [replace('/nested/dot.key', 1)]],
  ['unsafe-path', [replace('/nested/0', 1)]],
  ['unsafe-path', [replace('/missing/field', 1)]],
  ['conflicting-paths', [replace('/nested/first', 3), replace('/nested/first', 4)]],
  ['conflicting-paths', [replace('/nested', { first: 3 }), replace('/nested/first', 4)]],
  [
    'sibling-insertion-order',
    [
      { op: 'add', path: '/nested/z', value: 1 },
      { op: 'add', path: '/nested/a', value: 2 }
    ]
  ]
] as const)('reports %s instead of emitting a partial modifier', (reason, edits) => {
  expect(compileMongoStateDelta([edits], original, original)).toEqual({ mode: 'full', reason });
});

test('a shifted array uses its final value, including later edits to moved indices', () => {
  const final = { ...original, items: ['a', 'C'] };
  const delta = compileMongoStateDelta([[{ op: 'remove', path: '/items/1' }], [replace('/items/1', 'C')]], original, final);
  expect(delta.mode).toBe('delta');
  if (delta.mode === 'delta') {
    expect(formatMongoStateUpdate(delta.mutations, { revision: 2 })).toEqual({ $set: { revision: 2, 'state.items': ['a', 'C'] } });
  }
});

test('lowers only named paths and does not walk even a replacement value', () => {
  const unvisited = {
    get absent(): never {
      throw new Error('Unrelated or replacement payload was walked');
    }
  };
  const before = { ...original, unvisited };
  const after = { ...before, nested: unvisited };
  const delta = compileMongoStateDelta([[replace('/nested', unvisited)]], before, after);
  expect(delta.mode).toBe('delta');
  if (delta.mode === 'delta') expect(delta.mutations.get('nested')?.value).toBe(unvisited);
});

test('authoritative edits retain a pure root key-order change and legacy telemetry maps it to unsafe-delta', () => {
  const finalDocument = { items: original.items, nested: original.nested };
  const authoritative = authoritativeMongoEdits(original, finalDocument);
  expect(compileMongoStateDelta([authoritative], original, finalDocument)).toEqual({ mode: 'full', reason: 'root-edit' });
  const metadata = { v2Revision: 2 };
  const write = planSourceDocumentWrite(
    { targetDocumentId: 'target', expectedRevision: 1, finalDocument },
    { unchanged: false, captured: true, transitions: [] },
    original,
    metadata
  );
  expect(write.decision).toEqual({ mode: 'full', reason: 'unsafe-delta' });
  expect(Object.keys((write.update.$set as { state: typeof finalDocument }).state)).toEqual(['items', 'nested']);
});
