import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from '@jest/globals';
import {
  MAX_JOIN_SEED_DESCRIPTORS_PER_TRANSITION,
  freezeJoinSeedEdges,
  InvalidJoinSeedHistory,
  isJoinSeedHistory,
  isOwnedJoinSeedHistory,
  snapshotJoinSeedHistory
} from '@redemeine/projection-runtime-core';
import type { JoinSeedProvenance } from '@redemeine/projection';
import { orderId } from '../integration/joinMembershipFixture';
import { evidence } from '../integration/joinSeedFixture';

test('seed history rejects an extra non-enumerable provenance field', () => {
  const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId: randomUUID(), commitSequence: 0 });
  const hidden = Object.defineProperty({ ...proof }, 'extra', { value: 'unexpected', enumerable: false });
  assert.deepEqual(Object.keys(hidden), Object.keys(proof));
  assert.deepEqual(snapshotJoinSeedHistory([proof]), [proof]);
  assert.throws(() => snapshotJoinSeedHistory([hidden]), InvalidJoinSeedHistory);
});

test('seed history rejects malformed descriptors without invoking getters', () => {
  const source = randomUUID();
  const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 0 });
  const inherited = Object.setPrototypeOf(new Array<JoinSeedProvenance>(1), Object.assign(Object.create(Array.prototype), { 0: proof }));
  const limit = MAX_JOIN_SEED_DESCRIPTORS_PER_TRANSITION;
  let getterReads = 0;
  const accessor = Object.defineProperty([proof], 0, {
    get() {
      getterReads++;
      return proof;
    }
  });
  const proxy = new Proxy(proof, {
    getPrototypeOf() {
      getterReads++;
      return null;
    }
  });
  const descriptor = {
    ...proof,
    position: {
      ...proof.position,
      get kind() {
        getterReads += 1;
        return 'throughCommit';
      }
    }
  };
  for (const malformed of [
    accessor,
    [proxy],
    [Object.setPrototypeOf({ ...proof }, proxy)],
    [Object.defineProperty({ ...proof }, 'position', { enumerable: false })],
    [],
    new Array<JoinSeedProvenance>(1),
    inherited,
    [descriptor as JoinSeedProvenance],
    Array<JoinSeedProvenance>(limit + 1).fill(proof)
  ]) {
    assert.throws(() => snapshotJoinSeedHistory(malformed), InvalidJoinSeedHistory);
  }
  assert.equal(getterReads, 0);
  assert.deepEqual(snapshotJoinSeedHistory([proof]), [proof]);
});

test('snapshot owns the maximum history and edge evidence despite caller mutation', () => {
  const source = randomUUID();
  const position = { kind: 'throughCommit' as const, streamId: source, commitSequence: 0 };
  const proof = evidence(orderId, 'projection', position);
  const later = evidence(orderId, 'projection', { ...position, commitSequence: 1 });
  const limit = MAX_JOIN_SEED_DESCRIPTORS_PER_TRANSITION;
  const descriptors = Array.from({ length: limit }, (_, index) => (index % 2 ? later : proof));
  const expected = descriptors.map((entry) => ({ ...entry, position: { ...entry.position } }));
  const history = snapshotJoinSeedHistory(descriptors);
  const edges = freezeJoinSeedEdges([{ targetDocumentId: 'a', provenance: proof }]);
  position.commitSequence = 99;
  Object.assign(proof, { seedGeneration: 'caller-mutated' });
  descriptors.push(proof);
  assert.equal(descriptors.length, limit + 1);
  assert.deepEqual(history, expected);
  assert(isOwnedJoinSeedHistory(history));
  assert(isJoinSeedHistory(history));
  assert.equal(snapshotJoinSeedHistory(history), history);
  assert.deepEqual(edges[0]?.provenance, expected[0]);
  for (const item of [history, history[0], history[0]?.position, edges, edges[0], edges[0]?.provenance, edges[0]?.provenance.position])
    assert(Object.isFrozen(item));
});
