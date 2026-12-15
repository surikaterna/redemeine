import assert from 'node:assert/strict';
import { captureProjectionSourceEvent } from '../../../projection-runtime-core/src/contracts/projectionChangeCapture.ts';
import { certifyGreenfieldViewState } from '../../../projection-runtime-core/src/contracts/greenfieldViewState.ts';

const untouched = 'z'.repeat(12 * 1024 * 1024);
const changed = 'y'.repeat(untouched.length);
const event = { eventId: 'probe', eventIndex: 0 };

function probe(name, before, handler, shared) {
  const test = RegExp.prototype.test;
  const ownKeys = Reflect.ownKeys;
  const descriptor = Object.getOwnPropertyDescriptor;
  const scans = { admission: 0, unchanged: 0, changed: 0, sharedKeys: 0, copiedDescriptors: 0 };
  let admission = true;
  let copied;
  RegExp.prototype.test = function (value) {
    if (this.source === '[\\uD800-\\uDFFF]') {
      if (value === untouched) scans[admission ? 'admission' : 'unchanged']++;
      if (value === changed) scans.changed++;
    }
    return test.call(this, value);
  };
  Reflect.ownKeys = (value) => {
    if (!admission && shared && value === shared) scans.sharedKeys++;
    return ownKeys(value);
  };
  Object.getOwnPropertyDescriptor = (value, key) => {
    if (copied && value === copied) scans.copiedDescriptors++;
    return descriptor(value, key);
  };
  try {
    assert(certifyGreenfieldViewState(before));
    admission = false;
    const capture = captureProjectionSourceEvent(
      before,
      event,
      (draft) => {
        copied = handler(draft);
      },
      false,
      undefined,
      { greenfieldViewEdits: true }
    );
    assert(capture.transition);
    assert.equal(scans.admission, 1, name);
    assert.equal(scans.unchanged, 0, name);
    assert.equal(scans.sharedKeys, 0, name);
    console.log(JSON.stringify({ name, primitiveBytes: untouched.length, ...scans }));
    return scans;
  } finally {
    RegExp.prototype.test = test;
    Reflect.ownKeys = ownKeys;
    Object.getOwnPropertyDescriptor = descriptor;
  }
}

const shared = { values: Array.from({ length: 50_000 }, (_, i) => ({ i })) };
probe(
  'nested-one-line',
  { untouched, nested: { line: 0 }, shared },
  (draft) => {
    draft.nested.line++;
  },
  shared
);
assert.equal(
  probe('new-primitive', { untouched }, (draft) => {
    draft.untouched = changed;
  }).changed,
  1
);
const width = 4_096;
const wide = Object.fromEntries(Array.from({ length: width }, (_, index) => [`f${index}`, index]));
const copy = probe(
  'copied-record-add',
  { nested: { untouched, ...wide }, shared },
  (draft) => {
    draft.nested = { ...draft.nested, extra: 1 };
    return draft.nested;
  },
  shared
);
assert(copy.copiedDescriptors >= width, 'the newly copied immediate fields still require certification');
