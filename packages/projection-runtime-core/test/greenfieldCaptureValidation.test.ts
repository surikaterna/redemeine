import { expect, test } from '@jest/globals';
import {
  attachGreenfieldViewEdits,
  captureProjectionSourceEvent,
  isPortableProjectionChangeJson,
  readGreenfieldViewEdits,
  replayProjectionChangeTransition,
  type ProjectionChangeTransition,
  type ProjectionJsonValue
} from '../src';

const event = {
  eventId: 'event',
  eventIndex: 0,
  streamVersion: 0,
  type: 'Changed',
  aggregateId: 'one',
  aggregateType: 'Order',
  timestamp: '2026-11-19T00:00:00.000Z',
  payload: {}
};
const live = { greenfieldViewEdits: true } as const;

test('creation captures a frozen root addition for replay', () => {
  const { state, transition } = captureProjectionSourceEvent(
    { value: 1 },
    event,
    (draft) => {
      draft.value++;
    },
    true
  );
  expect(transition).toMatchObject({ changeType: 'create', patch: [{ op: 'add', path: '', value: { value: 2 } }] });
  expect(replayProjectionChangeTransition(undefined, transition!)).toEqual(state);
  for (const value of [state, transition, transition!.patch, transition!.patch[0]]) expect(Object.isFrozen(value)).toBe(true);
});

test('live edits require the captured transition and exact before, final state, write and version identities', () => {
  const before = { value: 1 };
  const { state, transition } = captureProjectionSourceEvent(before, event, () => {}, false, live);
  expect(transition?.changeType).toBe('noop');
  const expectedVersion = { revision: 1, incarnation: 'first' };
  const view = { targetDocumentId: 'one', expectedVersion, nextVersion: { ...expectedVersion, revision: 2 }, state };
  function attach(capture: ProjectionChangeTransition, baseline = before, final = state) {
    const write = { ...view, state: final };
    attachGreenfieldViewEdits(write, baseline, [capture]);
    return write;
  }
  expect(readGreenfieldViewEdits(attach(Object.freeze({ ...transition! })))).toBeUndefined();
  expect(readGreenfieldViewEdits(attach(transition!, { ...before }))).toBeUndefined();
  expect(readGreenfieldViewEdits(attach(transition!, before, { ...state }))).toBeUndefined();
  const write = attach(transition!);
  expect(readGreenfieldViewEdits(write)?.batches).toEqual([[]]);
  expect(readGreenfieldViewEdits({ ...write })).toBeUndefined();
  write.state = { ...state };
  expect(readGreenfieldViewEdits(write)).toBeUndefined();
  write.state = state;
  write.expectedVersion = { ...expectedVersion };
  expect(readGreenfieldViewEdits(write)).toBeUndefined();
});

test.each([-0, { count: -0 }, new Map(), new Set(), { $ref: 'links', $id: 'id' }, { _bsontype: 'ObjectId' }, { ['key\0']: 1 }, { surrogate: '\ud800' }])(
  'rejects nonportable baseline, final state and replay operand %#',
  (reference) => {
    const invalid = { value: 1, reference };
    expect(isPortableProjectionChangeJson(invalid)).toBe(false);
    const repaired = captureProjectionSourceEvent<{ reference: unknown }>(
      invalid,
      event,
      (draft) => {
        draft.reference = null;
      },
      false,
      live
    );
    expect(isPortableProjectionChangeJson(repaired.state)).toBe(true);
    expect(repaired.transition).toBeUndefined();
    const final = captureProjectionSourceEvent<{ reference: unknown }>(
      { reference: null },
      event,
      (draft) => {
        draft.reference = reference;
      },
      false,
      live
    );
    expect(final.transition).toBeUndefined();
    expect(
      replayProjectionChangeTransition(undefined, { ...event, changeType: 'create', patch: [{ op: 'add', path: '', value: invalid as ProjectionJsonValue }] })
    ).toBeUndefined();
  }
);
