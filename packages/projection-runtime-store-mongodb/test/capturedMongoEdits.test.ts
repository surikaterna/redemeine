import { coalesceCapturedMongoEdits } from '../src/greenfield/capturedMongoEdits';

test('resolves final operands, ignores overwritten paths and removes an actual cross-visit undo', () => {
  const before = { value: 1, branch: { child: 2 }, sibling: 3 };
  const after = { value: 1, branch: { child: 7 }, sibling: 5 };
  const edits = coalesceCapturedMongoEdits(
    [
      [
        { op: 'replace', path: '/value', value: 2 },
        { op: 'replace', path: '/branch/child', value: 4 }
      ],
      [
        { op: 'replace', path: '/value', value: 1 },
        { op: 'replace', path: '/branch', value: { child: 7 } }
      ],
      [{ op: 'replace', path: '/sibling', value: 5 }]
    ],
    before,
    after
  );
  expect(edits?.[0]).toHaveLength(2);
  expect(edits?.[0]).toEqual(
    expect.arrayContaining([
      { op: 'replace', path: '/branch', value: { child: 7 } },
      { op: 'replace', path: '/sibling', value: 5 }
    ])
  );
});

test('can coalesce an order-only edit to a subtree or discard it after exact order restoration', () => {
  const before = { nested: { a: 1, b: 2 }, untouched: true };
  const after = { ...before, nested: { b: 2, a: 1 } };
  const historyIndependent = [[{ op: 'order', path: '/nested' }]] as const;
  expect(coalesceCapturedMongoEdits(historyIndependent, before, after)).toEqual([[{ op: 'replace', path: '/nested', value: after.nested }]]);
  expect(coalesceCapturedMongoEdits(historyIndependent, before, structuredClone(before))).toEqual([[]]);
});

test('cancels tail shifts but collapses an unresolved interior shift to the safe array', () => {
  const before = { arr: [1, 2, 3] };
  expect(coalesceCapturedMongoEdits([[{ op: 'add', path: '/arr/3', value: 4 }], [{ op: 'remove', path: '/arr/3' }]], before, { arr: [1, 2, 3] })).toEqual([[]]);
  expect(coalesceCapturedMongoEdits([[{ op: 'remove', path: '/arr/1' }], [{ op: 'replace', path: '/arr/1', value: 4 }]], before, { arr: [1, 4] })).toEqual([
    [{ op: 'replace', path: '/arr', value: [1, 4] }]
  ]);
});
