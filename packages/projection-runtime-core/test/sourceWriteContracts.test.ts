import { expect, test } from '@jest/globals';
import {
  buildProjectionChangesReceipt,
  matchProjectionChangesReceipt,
  projectionChangesIdentity,
  projectionUuidToBase64Url22,
  validateCommitProjectionSourceCommitRelationships as validate,
  validateProjectionChangesState
} from '../src';
import { invalidChangeMetadataRequests, withSerializerLikeTargetIds, withTarget, withUnicodeChangeMetadata } from './projectionChangeMetadataFixtures';
import { projectionChangesRequest } from './projectionChangesStoreConformance';

const request = projectionChangesRequest();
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
  expect(validate({ ...base, progress, finalDocuments: [] })).toMatch(/exactly match/);
  expect(validate({ ...base, progress, finalDocuments: [...base.finalDocuments, { ...base.finalDocuments[0]!, targetDocumentId: 'two' }] })).toMatch(
    /exactly match/
  );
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
