import { expect, jest, test } from '@jest/globals';
import { isOwnedProjectionJson, ownProjectionJson, type ProjectionJsonValue } from '../src';

test('does not trust shallow freezing and seals deep aliased data in place', () => {
  const nested = JSON.parse(`${'['.repeat(4_000)}0${']'.repeat(4_000)}`) as ProjectionJsonValue[];
  const root = Object.freeze({ a: nested, b: nested });
  expect(isOwnedProjectionJson(root)).toBe(false);
  expect(ownProjectionJson(root)).toBe(true);
  expect(root.a).toBe(nested);
  expect(root.b).toBe(nested);
  expect(isOwnedProjectionJson(nested)).toBe(true);
  expect(ownProjectionJson({ another: nested })).toBe(true);
  let node: ProjectionJsonValue | undefined = nested;
  for (let i = 0; i < 4_000; i++) {
    if (!Array.isArray(node) || !Object.isFrozen(node)) throw new Error(`Not immutable at depth ${i}.`);
    node = node[0];
  }
  expect(node).toBe(0);
});

test('rejects accessors without evaluating them or partially freezing earlier data', () => {
  const get = jest.fn(() => 'secret');
  const child = { count: 1 };
  const accessor = Object.defineProperty({}, 'hidden', { enumerable: true, get });
  const input = { accessor, child };
  expect(ownProjectionJson(input)).toBe(false);
  expect(get).not.toHaveBeenCalled();
  expect(Object.isFrozen(child)).toBe(false);
  expect(isOwnedProjectionJson(input)).toBe(false);
});

test('rejects cycles, sparse arrays, non-JSON values and proxies without triggering traps', () => {
  const recursive: { next?: unknown } = {};
  recursive.next = recursive;
  const sparse = [0, 1];
  Reflect.deleteProperty(sparse, '0');
  const trap = jest.fn(() => Reflect.ownKeys({}));
  const proxy = new Proxy({}, { ownKeys: trap });
  for (const invalid of [recursive, sparse, { value: NaN }, { value: undefined }, new Date(), proxy]) {
    expect(ownProjectionJson(invalid)).toBe(false);
    expect(Object.isFrozen(invalid)).toBe(false);
  }
  expect(trap).not.toHaveBeenCalled();
});

test.each([new Date(0), new Uint8Array([5]), new Map(), new Set()])('does not certify or partially freeze a graph with a re-prototyped %p', (exotic) => {
  const child = { count: 1 };
  const disguised = Object.setPrototypeOf(exotic, Object.prototype);
  // The sibling would freeze first if discovery were not a separate phase.
  const input = { disguised, child };
  expect(ownProjectionJson(input)).toBe(false);
  expect(isOwnedProjectionJson(disguised)).toBe(false);
  expect(Object.isFrozen(disguised)).toBe(false);
  expect(Object.isFrozen(child)).toBe(false);
  expect(Object.isFrozen(input)).toBe(false);
});

test('rejects dense array subclasses without trying inherited behavior', () => {
  const get = jest.fn(() => 'custom');
  class CustomArray extends Array<number> {}
  Object.defineProperty(CustomArray.prototype, 'map', { get });
  const custom = CustomArray.of(1, 2);
  expect(ownProjectionJson({ custom })).toBe(false);
  expect(get).not.toHaveBeenCalled();
  expect(Object.isFrozen(custom)).toBe(false);
});
