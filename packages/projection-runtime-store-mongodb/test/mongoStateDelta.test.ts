import { coalesceCapturedMongoEdits } from '../src/greenfield/capturedMongoEdits';
import { compileMongoStateDelta, formatMongoStateUpdate, type MongoStateEdit } from '../src/store/mongoStateDelta';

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

test.each([
  {
    name: 'single array cell',
    before: original.items,
    after: ['a', 'B', 'c'],
    edits: [replace('/items/1', 'B')],
    fields: { 'state.items.1': 'B' }
  },
  {
    name: 'array reorder',
    before: original.items,
    after: ['c', 'b', 'a'],
    edits: [replace('/items/0', 'c'), replace('/items/2', 'a')],
    fields: { 'state.items.0': 'c', 'state.items.2': 'a' }
  },
  {
    name: 'nested array leaf',
    before: [{ count: 1 }, { count: 2 }],
    after: [{ count: 1 }, { count: 3 }],
    edits: [replace('/items/1/count', 3)],
    fields: { 'state.items.1.count': 3 }
  }
])('lowers $name to exact indexed fields', ({ before, after, edits, fields }) => {
  const delta = compileMongoStateDelta([edits], { items: before }, { items: after });
  if (delta.mode !== 'delta') throw new Error(delta.reason);
  expect(formatMongoStateUpdate(delta.mutations, {})).toStrictEqual({ $set: fields });
});

test('only a real root key-order change coalesces an order witness into a full replacement', () => {
  const finalDocument = { items: original.items, nested: original.nested };
  const witness = [[{ op: 'order', path: '' }]] as const;
  expect(coalesceCapturedMongoEdits(witness, original, { ...original })).toEqual([[]]);
  const edits = coalesceCapturedMongoEdits(witness, original, finalDocument);
  expect(edits).toEqual([[replace('', finalDocument)]]);
  const root = edits?.[0]?.[0];
  if (!edits || root?.op !== 'replace') throw new Error('Expected root replacement');
  expect(root.value).toBe(finalDocument);
  expect(Object.keys(finalDocument)).toEqual(['items', 'nested']);
  expect(compileMongoStateDelta(edits, original, finalDocument)).toEqual({ mode: 'full', reason: 'root-edit' });
});
