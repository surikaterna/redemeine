import { captureProjectionSourceEvent } from '../src/contracts/projectionChangeCapture';
import { attachGreenfieldViewEdits, readGreenfieldViewEdits } from '../src/contracts/greenfieldViewEdits';
import { certifyGreenfieldViewState } from '../src/contracts/greenfieldViewState';
import type { ProjectionJsonValue } from '../src/contracts/sourceCommit';

const event = {
  eventId: 'event',
  eventIndex: 0,
  streamVersion: 1,
  aggregateType: 'Order',
  aggregateId: 'one',
  type: 'edit',
  payload: {},
  timestamp: '2026-12-07T00:00:00.000Z'
};
const version = { revision: 1, incarnation: 'first' };

function live<T extends ProjectionJsonValue>(before: T, recipe: Parameters<typeof captureProjectionSourceEvent<T>>[2]) {
  expect(certifyGreenfieldViewState(before)).toBe(true);
  const { state, transition } = captureProjectionSourceEvent(before, event, recipe, false, undefined, { greenfieldViewEdits: true });
  const view = { targetDocumentId: 'one', expectedVersion: version, nextVersion: { ...version, revision: 2 }, state };
  attachGreenfieldViewEdits(view, before, [transition!]);
  return { state, patch: transition!.patch, edits: readGreenfieldViewEdits(view)?.batches[0] };
}

test('copied object removes fields and appends fields without replacing retained values', () => {
  const before = { nested: { blob: 'z'.repeat(4096), obsolete: 1, keep: 2 } } as { nested: Record<string, ProjectionJsonValue> };
  const result = live(before, (draft) => {
    const { obsolete, ...kept } = draft.nested;
    draft.nested = { ...kept, extra: 1 };
  });
  expect(result.edits).toEqual([
    { op: 'remove', path: '/nested/obsolete' },
    { op: 'add', path: '/nested/extra', value: 1 }
  ]);
  expect(result.patch).toEqual([{ op: 'replace', path: '/nested', value: result.state.nested }]);
});

test('copy inserting ahead of a surviving key cannot be expressed as a dotted append', () => {
  const before = { nested: { keep: 2 } } as { nested: Record<string, ProjectionJsonValue> };
  const result = live(before, (draft) => {
    draft.nested = { extra: 1, ...draft.nested };
  });
  expect(result.edits).toEqual([{ op: 'replace', path: '/nested', value: result.state.nested }]);
  expect(Object.keys(result.state.nested)).toEqual(['extra', 'keep']);
});

test('copied array tail edits require an identical retained prefix', () => {
  const before = { items: ['large operand', 'last'] };
  expect(
    live(before, (draft) => {
      draft.items = [...draft.items, 'tail'];
    }).edits
  ).toEqual([{ op: 'add', path: '/items/2', value: 'tail' }]);
  expect(
    live(before, (draft) => {
      draft.items = draft.items.slice(0, -1);
    }).edits
  ).toEqual([{ op: 'remove', path: '/items/1' }]);
  expect(
    live(before, (draft) => {
      draft.items = [...draft.items.slice(1), 'x', 'y'];
    }).edits
  ).toEqual([{ op: 'replace', path: '/items', value: ['last', 'x', 'y'] }]);
});
