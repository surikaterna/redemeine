import { Buffer } from 'node:buffer';
import { expect, jest, test } from '@jest/globals';
import {
  JoinTurnBudget,
  MAX_JOIN_TARGETS,
  ProjectionJoinCapacityError,
  MAX_JOIN_TARGET_BYTES,
  MAX_JOIN_TURN_BYTES,
  MAX_JOIN_TURN_KEYS,
  measureJoinTargetSet,
  checkedJoinMembershipKey
} from '../src';

test.each(['entries', 'bytes'])('turn budget charges repeated measured %s exactly to capacity', (limit) => {
  const budget = new JoinTurnBudget();
  const targets = limit === 'entries' ? Array.from({ length: MAX_JOIN_TARGETS }, (_, index) => String(index)).sort() : ['é'.repeat(MAX_JOIN_TURN_BYTES / 32)];
  const bytes = measureJoinTargetSet(targets);
  const batches = limit === 'entries' ? MAX_JOIN_TURN_KEYS / targets.length : MAX_JOIN_TURN_BYTES / bytes;
  for (let i = 0; i < batches; i++) budget.addMeasured(targets.length, bytes);
  expect(() => budget.addMeasured(1, 1)).toThrow(ProjectionJoinCapacityError);
});

test('rejects oversized, duplicate and unsorted target sets', () => {
  const ids = Array.from({ length: MAX_JOIN_TARGETS + 1 }, (_, i) => String(i)).sort();
  expect(() => measureJoinTargetSet(ids)).toThrow(/count exceeds capacity/);
  expect(() => measureJoinTargetSet(['a', 'a'])).toThrow(/sorted, unique/);
  expect(() => measureJoinTargetSet(['b', 'a'])).toThrow(/sorted, unique/);
});

test('tuple keys preserve escapes and reject malformed identifiers', () => {
  const parts = ['p', 'g\\', 'Order', 'é'];
  expect(checkedJoinMembershipKey(...parts)).toBe(JSON.stringify(parts));
  expect(() => checkedJoinMembershipKey(...parts, '\ud800')).toThrow(/Unicode/);
});

test('counts raw UTF-8 and the exact JSON row boundary, including Unicode and escapes', () => {
  const escapes = '\0\b\t\n\f\r"\\\u001fé🦄';
  const space = MAX_JOIN_TARGET_BYTES - Buffer.byteLength(JSON.stringify([escapes]));
  const id = escapes + 'x'.repeat(space);
  expect(measureJoinTargetSet([id])).toBe(Buffer.byteLength(id));
  expect(() => measureJoinTargetSet([`${id}x`])).toThrow(/target bytes exceed capacity/);
});

test('measures each target occurrence once without encoding whole rows', () => {
  const repeated = 'same-é🦄';
  const rows = [[repeated], [repeated], [repeated]];
  const measure = jest.spyOn(Buffer, 'byteLength');
  const encode = jest.spyOn(TextEncoder.prototype, 'encode');
  try {
    for (const row of rows) measureJoinTargetSet(row);
    expect(measure.mock.calls.filter(([value]) => value === repeated)).toHaveLength(rows.length);
    expect(encode).not.toHaveBeenCalled();
  } finally {
    measure.mockRestore();
    encode.mockRestore();
  }
});
