import { expect, test } from '@jest/globals';
import { InMemoryGreenfieldProjectionStore } from '../src';

test('readView returns only detached state for the requested projection, generation and target', () => {
  const scope = { projectionName: 'counter', projectionGeneration: 'one' };
  const store = new InMemoryGreenfieldProjectionStore({ views: [{ ...scope, targetDocumentId: 'a', state: { counts: [1] } }] });
  const result = store.readView(scope, 'a');
  expect(result).toEqual({ counts: [1] });
  (result as { counts: number[] }).counts.push(2);
  expect(store.readView(scope, 'a')).toEqual({ counts: [1] });
  expect(store.readView(scope, 'b')).toBeNull();
  expect(store.readView({ ...scope, projectionGeneration: 'two' }, 'a')).toBeNull();
  expect(store.readView({ ...scope, projectionName: 'other' }, 'a')).toBeNull();
});
