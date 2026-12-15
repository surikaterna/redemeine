import { GreenfieldBsonOrder } from '../src/contracts/greenfieldBsonOrder';
import { captureProjectionSourceEvent } from '../src/contracts/projectionChangeCapture';
import { attachGreenfieldViewEdits, readGreenfieldViewEdits } from '../src/contracts/greenfieldViewEdits';
import { certifyGreenfieldViewState } from '../src/contracts/greenfieldViewState';

test('order-only root and nested changes use private witnesses, never history payloads', () => {
  const before = { nested: { a: 1, b: 2 }, keep: { untouched: true }, scalar: 1 };
  const after = { keep: before.keep, scalar: 1, nested: { b: 2, a: 1 } };
  const observed = new GreenfieldBsonOrder();
  expect(certifyGreenfieldViewState(before)).toBe(true);
  expect(certifyGreenfieldViewState(after, observed)).toBe(true);
  expect(observed.changes(before, after, [])).toEqual([
    { op: 'order', path: '' },
    { op: 'order', path: '/nested' }
  ]);
});

test('a proved append and replacement account for order without a private witness', () => {
  const before = { nested: { a: 1, b: 2 } };
  const after = { nested: { a: 3, b: 2, c: 4 } };
  const observed = new GreenfieldBsonOrder();
  expect(certifyGreenfieldViewState(before)).toBe(true);
  expect(certifyGreenfieldViewState(after, observed)).toBe(true);
  expect(
    observed.changes(before, after, [
      { op: 'replace', path: '/nested/a', value: 3 },
      { op: 'add', path: '/nested/c', value: 4 }
    ])
  ).toEqual([]);
});

test('replacement refinement shares certification without removing the JSON history update', () => {
  const before = { nested: { unchanged: [{ count: 2 }], line: 1 } };
  const version = { revision: 1, incarnation: 'first' };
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
  expect(certifyGreenfieldViewState(before)).toBe(true);
  for (const line of [1, 2]) {
    const visit = captureProjectionSourceEvent(
      before,
      event,
      (draft) => {
        draft.nested = { unchanged: [...draft.nested.unchanged], line };
      },
      false,
      undefined,
      { greenfieldViewEdits: true }
    );
    expect(visit.transition?.patch).toEqual([{ op: 'replace', path: '/nested', value: visit.state.nested }]);
    const view = { targetDocumentId: 'one', expectedVersion: version, nextVersion: { ...version, revision: 2 }, state: visit.state };
    attachGreenfieldViewEdits(view, before, [visit.transition!]);
    expect(readGreenfieldViewEdits(view)?.batches).toEqual([line === 1 ? [] : [{ op: 'replace', path: '/nested/line', value: 2 }]]);
  }
});
