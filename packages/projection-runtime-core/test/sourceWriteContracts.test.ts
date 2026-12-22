import { expect, test } from '@jest/globals';
import {
  buildProjectionChangesReceipt,
  captureProjectionSourceEvent,
  matchNativeProjectionCaptures,
  MISSING_PROJECTION_CHANGES_HISTORY,
  matchProjectionChangesReceipt,
  projectionChangesHistoryFailure,
  projectionChangesIdentity,
  projectionChangesResumeToken,
  projectionUuidToBase64Url22,
  registerNativeProjectionCaptureSnapshot,
  sealProjectionCaptureRequest,
  type ProjectionChangeTransition,
  validateCommitProjectionSourceCommitRelationships as validate,
  validateProjectionChangesState
} from '../src';
import { invalidChangeMetadataRequests, withSerializerLikeTargetIds, withTarget, withUnicodeChangeMetadata } from './projectionChangeMetadataFixtures';
import { projectionChangesRequest } from './projectionChangesStoreConformance';

const request = projectionChangesRequest();

function nativeNoop() {
  const input = projectionChangesRequest(1);
  const state = { value: 1, kept: 'yes' };
  const targetDocumentId = 'one';
  const targets = [{ targetDocumentId, state, revision: 1, sourceProgress: {} }];
  const origin = { targets, links: [], ownRecordSequence: null };
  registerNativeProjectionCaptureSnapshot(origin);
  const capture = captureProjectionSourceEvent(state, input.commit.events[0]!, () => {}, false, { snapshot: origin, targetId: targetDocumentId });
  if (capture.transition?.changeType !== 'noop') throw new Error('Expected native noop');
  function seal(transition: ProjectionChangeTransition) {
    const transitions = [transition];
    const statePatch = { kind: 'ordered' as const, transitions };
    return sealProjectionCaptureRequest({
      ...input,
      finalDocuments: [{ ...input.finalDocuments[0]!, finalDocument: capture.state, statePatch }],
      additionalWrites: [{ ...input.additionalWrites![0], targets: [{ targetDocumentId, transitions }] }]
    });
  }
  const sealed = seal(capture.transition);
  expect(matchNativeProjectionCaptures(sealed, origin, origin)?.get(targetDocumentId)).toMatchObject({ captured: true, unchanged: true });
  return { origin, sealed, seal, transition: capture.transition };
}

test('sealing preserves shared history and hint transitions but cannot authenticate a copied noop', () => {
  const { origin, sealed, seal, transition } = nativeNoop();
  const hint = sealed.finalDocuments[0]!.statePatch;
  if (hint?.kind !== 'ordered') throw new Error('Expected ordered hint');
  expect(hint.transitions).toBe(sealed.additionalWrites![0].targets[0]!.transitions);
  const forged = seal(Object.freeze({ ...transition }));
  expect(forged).toEqual(sealed);
  expect(matchNativeProjectionCaptures(forged, origin, origin)).toBeUndefined();
});

test('a genuine capture is bound to the registered read, not an identical second read', () => {
  const { origin, sealed } = nativeNoop();
  const other = { ...origin };
  registerNativeProjectionCaptureSnapshot(other);
  expect(matchNativeProjectionCaptures(sealed, origin, other)).toBeUndefined();
});

test.each(invalidChangeMetadataRequests(request))('rejects invalid change metadata: %s', (_, malformed) => {
  expect(validate(malformed)).toMatch(/metadata|keys collide/);
});

test('preserves Unicode, whitespace and serializer-like target IDs as values', () => {
  for (const input of [withTarget(request, ' order '), withUnicodeChangeMetadata(request), withSerializerLikeTargetIds(request)]) {
    expect(validate(input)).toBeNull();
    const receipt = buildProjectionChangesReceipt(input);
    if (receipt?.kind !== 'projection_changes') throw new Error('Expected changes');
    expect(receipt.targets.map((target) => target.targetDocumentId)).toEqual(input.finalDocuments.map((document) => document.targetDocumentId));
    const identity = projectionChangesIdentity(input)!;
    expect(matchProjectionChangesReceipt(identity, receipt)).toBe('committed');
    expect(matchProjectionChangesReceipt(identity, { ...receipt, targets: [] })).toBe('mismatch');
    expect(matchProjectionChangesReceipt(identity, { ...receipt, commitId: 'other' })).toBe('mismatch');
  }
});

test('rejects obsolete fields and progress-only or unmarked targets', () => {
  const obsolete = { ...request, migrationReceipt: {} };
  expect(validate(obsolete)).toBe('unsupported source commit request fields');
  const { additionalWrites: _, ...base } = request;
  const target = { targetDocumentId: 'one', expected: {}, final: { [projectionUuidToBase64Url22(request.commit.streamId)]: 0 } };
  const progress = { strategy: 'in_document' as const, targets: [target] };
  expect(validate({ ...base, progress })).toBeNull();
  expect(validate({ ...base, progress: { ...progress, targets: [{ ...target, targetDocumentId: 'two' }] } })).toMatch(/exactly match/);
  expect(validate({ ...base, progress, finalDocuments: [] })).toMatch(/exactly match/);
  expect(validate({ ...base, progress, finalDocuments: [...base.finalDocuments, { ...base.finalDocuments[0]!, targetDocumentId: 'two' }] })).toMatch(
    /exactly match/
  );
});

test('portable replay must produce the final document', () => {
  const input = projectionChangesRequest(1);
  const snapshot = { targets: [{ targetDocumentId: 'one', state: { value: 1, kept: 'yes' }, revision: 1, sourceProgress: {} }] };
  expect(validateProjectionChangesState(input, snapshot)).toBeNull();
  const different = { ...input.finalDocuments[0]!, finalDocument: { value: 3, kept: 'yes' } };
  expect(validateProjectionChangesState({ ...input, finalDocuments: [different] }, snapshot)).toBe('projection change patch does not match the final document');
});

test('receipt advances the observed revision and matches only the recorded collection', () => {
  const input = projectionChangesRequest(2);
  const identity = projectionChangesIdentity(input)!;
  const receipt = buildProjectionChangesReceipt(input);
  if (receipt?.kind !== 'projection_changes') throw new Error('Expected changes');
  expect(receipt.targets[0]).toMatchObject({ previousRevision: 2, revision: 3 });
  expect(matchProjectionChangesReceipt(identity, receipt)).toBe('committed');
  expect(matchProjectionChangesReceipt(identity, { ...receipt, collection: 'other' })).toBe('mismatch');
});

test('an empty receipt must omit targets entirely', () => {
  const input = { ...request, finalDocuments: [], stagedLinks: [], additionalWrites: [{ ...request.additionalWrites![0], targets: [] }] as const };
  expect(validate(input)).toBeNull();
  const identity = projectionChangesIdentity(input)!;
  const receipt = buildProjectionChangesReceipt(input);
  if (receipt?.kind !== 'projection_changes_empty') throw new Error('Expected empty receipt');
  expect(matchProjectionChangesReceipt(identity, receipt)).toBe('committed');
  const malformed = { ...receipt, targets: [] };
  expect(matchProjectionChangesReceipt(identity, malformed)).toBe('mismatch');
});

test('resume tokens separate generations and applications of the same commit', () => {
  const token = projectionChangesResumeToken(request, 'first');
  expect(buildProjectionChangesReceipt(request, 'first')?.resumeToken).toBe(token);
  expect(projectionChangesResumeToken({ ...request, projectionGeneration: 'g2' }, 'first')).not.toBe(token);
  expect(projectionChangesResumeToken(request, 'second')).not.toBe(token);
  expect(projectionChangesResumeToken(request)).not.toBe(token);
});

test('missing history fails at the committed own-record sequence, not before', () => {
  const input = projectionChangesRequest(1);
  const source = { sourceId: input.commit.streamId, expectedSequence: 0, finalSequence: 1 };
  const recorded = { ...input, progress: { strategy: 'own_record' as const, source } };
  expect(validate(recorded)).toBeNull();
  const snapshot = { targets: [], links: [], ownRecordSequence: 0 };
  expect(projectionChangesHistoryFailure(recorded, snapshot)).toBeNull();
  expect(projectionChangesHistoryFailure(recorded, { ...snapshot, ownRecordSequence: 1 })).toBe(MISSING_PROJECTION_CHANGES_HISTORY);
});

test.each([-0, { count: -0 }, new Map(), new Set(), { $ref: 'links', $id: 'id' }, { _bsontype: 'ObjectId' }, { ['key\0']: 1 }, { surrogate: '\ud800' }])(
  'recorded state rejects nonportable input %#',
  (reference) => {
    const finalDocument = { value: 1, reference };
    const append = request.additionalWrites![0];
    const target = append.targets[0]!;
    const transition = projectionChangesRequest().additionalWrites![0].targets[0]!.transitions[0]!;
    Object.assign(transition.patch[0]!, { value: finalDocument });
    const input = {
      ...request,
      finalDocuments: [{ ...request.finalDocuments[0]!, finalDocument }],
      additionalWrites: [{ ...append, targets: [{ ...target, transitions: [transition] }] }] as const
    };
    const snapshot = { targets: [{ targetDocumentId: 'one', state: null, revision: null, sourceProgress: {} }] };
    expect(validateProjectionChangesState(request, snapshot)).toBeNull();
    expect(validateProjectionChangesState<unknown>(input, snapshot)).toMatch(/portable JSON/);
    expect(validateProjectionChangesState<unknown>({ ...input, additionalWrites: [append] }, snapshot)).toMatch(/portable JSON/);
    expect(validateProjectionChangesState<unknown>(request, { targets: [{ ...snapshot.targets[0]!, state: finalDocument, revision: 1 }] })).toMatch(
      /portable JSON/
    );
  }
);
