import { GreenfieldBsonOrder } from '../src/contracts/greenfieldBsonOrder';
import { certifyGreenfieldViewState } from '../src/contracts/greenfieldViewState';

test('order-only root and nested changes use private witnesses, never history payloads', () => {
  const before = { nested: { a: 1, b: 2 }, keep: { untouched: true }, scalar: 1 };
  const after = { keep: before.keep, scalar: 1, nested: { b: 2, a: 1 } };
  const observed = new GreenfieldBsonOrder();
  expect(certifyGreenfieldViewState(before)).toBe(true);
  expect(certifyGreenfieldViewState(after, observed)).toBe(true);
  expect(observed.changes(before, after, [])).toEqual([{ op: 'order', path: '' }, { op: 'order', path: '/nested' }]);
});

test('a proved append and replacement account for order without a private witness', () => {
  const before = { nested: { a: 1, b: 2 } };
  const after = { nested: { a: 3, b: 2, c: 4 } };
  const observed = new GreenfieldBsonOrder();
  expect(certifyGreenfieldViewState(before)).toBe(true);
  expect(certifyGreenfieldViewState(after, observed)).toBe(true);
  expect(observed.changes(before, after, [
    { op: 'replace', path: '/nested/a', value: 3 }, { op: 'add', path: '/nested/c', value: 4 }
  ])).toEqual([]);
});
