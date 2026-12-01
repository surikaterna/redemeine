import { expect, test } from '@jest/globals';
import { snapshotJoinSeedState } from '../src/joinSeedState';

test('reader snapshot is detached, preserves aliases, and charges exact portable JSON bytes', () => {
  const shared = ['🍎', '\n"\\', null, false, 1e-10];
  const state = { '🌅"': shared, a: [shared, [], {}], b: {} };
  const snapshot = snapshotJoinSeedState(state);
  expect(snapshot.bytes).toBe(Buffer.byteLength(JSON.stringify(snapshot.state)));
  expect(snapshot.state).toEqual(state);
  const detached = snapshot.state as typeof state;
  expect(detached['🌅"']).not.toBe(shared);
  expect(detached.a[0]).toBe(detached['🌅"']);
  expect(Object.isFrozen(detached['🌅"'])).toBe(true);
  expect(Object.isFrozen(shared)).toBe(false);
});

test('per-state byte limit is inclusive and charges UTF-8 bytes and repeated aliases', () => {
  const boundary = 'é'.repeat((1024 * 1024 - 2) / 2);
  expect(snapshotJoinSeedState(boundary).bytes).toBe(1024 * 1024);
  expect(() => snapshotJoinSeedState(`${boundary}a`)).toThrow('state exceeds capacity');
  let shared: unknown = 'x';
  for (let i = 0; i < 30; i += 1) shared = [shared, shared];
  expect(() => snapshotJoinSeedState(shared)).toThrow('state exceeds capacity');
});
