import { expect, test } from '@jest/globals';
import { validateCommitProjectionSourceCommitRelationships as validate } from '../src';
import { projectionChangesRequest } from './projectionChangesStoreConformance';

const invalidList = 'Invalid joined candidate absence fences.';
const invalidOverlap = 'Duplicate or written joined candidate absence fence.';

test.each([
  { label: 'a string', ids: 'absent', reason: invalidList },
  { label: 'an array-like object', ids: { 0: 'absent', length: 1 }, reason: invalidList },
  { label: 'null', ids: null, reason: invalidList },
  { label: 'an empty list', ids: [], reason: invalidList },
  { label: 'duplicate candidates', ids: ['absent', 'absent'], reason: invalidOverlap },
  { label: 'a written candidate', ids: ['one'], reason: invalidOverlap }
])('rejects $label', ({ ids, reason }) => {
  const request = {
    ...projectionChangesRequest(),
    mode: 'atomic-all-joined-witnessed' as const,
    joinedCommitReadId: '00000000-0000-4000-8000-000000000004',
    stagedLinks: [],
    joinMembershipFences: [{ aggregateType: 'Order', aggregateId: 'one', expectedRevision: null, targetDocumentIds: ['one'] }],
    absentCandidateDocumentIds: ids as readonly string[]
  };
  expect(validate(request)).toBe(reason);
  expect(validate({ ...request, absentCandidateDocumentIds: ['absent'] })).toBeNull();
});
