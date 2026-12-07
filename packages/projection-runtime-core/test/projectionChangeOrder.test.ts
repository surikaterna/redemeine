import { expect, jest, test } from '@jest/globals';
import type { Draft } from 'immer';
import {
  type ProjectionJsonValue, type ProjectionSourceEvent, captureProjectionSourceEvent, ownProjectionState, replayProjectionChangeTransition
} from '../src';

const event: ProjectionSourceEvent = {
  eventId: '00000000-0000-4000-8000-000000000001', eventIndex: 0, streamVersion: 1,
  aggregateType: 'Order', aggregateId: 'O', type: 'update', payload: {}, timestamp: '2026-12-07T00:00:00.000Z'
};

function capture<T>(before: T, recipe: (draft: Draft<T>) => void) {
  return captureProjectionSourceEvent(before, event, recipe, false, undefined, { preserveKeyOrder: true });
}

function expectReplay<T extends ProjectionJsonValue>(before: T, recipe: (draft: Draft<T>) => void) {
  const { state, transition } = capture(before, recipe);
  expect(JSON.stringify(replayProjectionChangeTransition(before, transition!))).toBe(JSON.stringify(state));
  return transition!.patch;
}

test('repair the retained objects, not a replaced alias or shifted array slot already in the patch', () => {
  expect(expectReplay({ rows: [{ a: 1, b: 2 }, { a: 3, b: 4 }], fields: { a: 1, b: 2 }, alias: { a: 0, b: 0 } }, (draft) => {
    draft.alias = draft.fields;
    Reflect.deleteProperty(draft.fields, 'a');
    draft.fields.a = 1;
    const first = draft.rows[0]!;
    Reflect.deleteProperty(first, 'a');
    first.a = 1;
    draft.rows.reverse();
  })).toContainEqual({ op: 'add', path: '/fields/a', value: 1 });
});

test('repair named keys with additions, escaped paths and canonical numeric keys', () => {
  const patch = expectReplay({ 'a/b~': { '2': 2, '9': 9, a: 1, b: 2 } }, (draft) => {
    const field = draft['a/b~'] as Record<string, number>;
    Reflect.deleteProperty(field, 'a');
    field.extra = 3;
    field.a = 1;
    field['1'] = 1;
  });
  expect(patch).toContainEqual({ op: 'add', path: '/a~1b~0/a', value: 1 });
  expect(patch).not.toContainEqual({ op: 'remove', path: '/a~1b~0/2' });
});

test('a reorder plus edits in the moved field records the finalized value only once', () => {
  expect(expectReplay({ first: { data: 'old' }, second: 2 }, (draft) => {
    const first = draft.first;
    Reflect.deleteProperty(draft, 'first');
    draft.first = first;
    first.data = 'new';
  })).toEqual([{ op: 'remove', path: '/first' }, { op: 'add', path: '/first', value: { data: 'new' } }]);
});

test('order capture adds no 50,000-slot array enumeration to an ordinary leaf update', () => {
  const before = {
    rows: Array.from({ length: 50_000 }, (_, value) => ({ value })),
    unrelated: Array.from({ length: 50_000 }, (_, value) => ({ value }))
  };
  expect(ownProjectionState(before)).toBe(true);
  const measure = (preserveKeyOrder: boolean) => {
    const keys = jest.spyOn(Object, 'keys');
    const ownKeys = jest.spyOn(Reflect, 'ownKeys');
    try {
      const { state, transition } = captureProjectionSourceEvent(before, event, (draft) => {
        draft.rows[49_999]!.value = -1;
      }, false, undefined, { preserveKeyOrder });
      const wide = ([value]: readonly unknown[]) => Array.isArray(value) && value.length === 50_000;
      return {
        keys: keys.mock.calls.filter(wide).length,
        ownKeys: ownKeys.mock.calls.filter(wide).length,
        patch: transition!.patch,
        shared: before.unrelated === state.unrelated && before.rows[0] === state.rows[0]
      };
    } finally {
      keys.mockRestore();
      ownKeys.mockRestore();
    }
  };
  expect(measure(true)).toEqual(measure(false));
  expect(measure(true)).toEqual({ keys: 0, ownKeys: 1, patch: [{ op: 'replace', path: '/rows/49999/value', value: -1 }], shared: true });
});
