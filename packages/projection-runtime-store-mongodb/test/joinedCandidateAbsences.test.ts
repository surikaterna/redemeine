import { afterAll, expect, jest, test } from '@jest/globals';
import { MongoClient } from 'mongodb';
import { projectionChangesRequest } from '../../projection-runtime-core/test/projectionChangesStoreConformance';
import { createMongoJoinedSourceCommitStore, type ProjectionDocumentRecord } from '../src';

const client = new MongoClient('mongodb://127.0.0.1:1', { serverSelectionTimeoutMS: 100 });
const db = client.db('absence_validation');
const scope = { projectionName: 'orders', projectionGeneration: 'g1' };
const { store } = createMongoJoinedSourceCommitStore({
  scope,
  mongoClient: client,
  collection: db.collection<ProjectionDocumentRecord<{ value: number }>>('views'),
  linkCollection: db.collection('links'),
  joinMembershipCollection: db.collection('members'),
  dedupeCollection: db.collection('progress'),
  changeCollection: db.collection('changes')
});
const startSession = jest.spyOn(client, 'startSession');
afterAll(() => client.close());

const invalidList = 'Invalid joined candidate absence fences.';
const invalidOverlap = 'Duplicate or written joined candidate absence fence.';

test.each([
  { label: 'a string', ids: 'absent', reason: invalidList },
  { label: 'an array-like object', ids: { 0: 'absent', length: 1 }, reason: invalidList },
  { label: 'null', ids: null, reason: invalidList },
  { label: 'an empty list', ids: [], reason: invalidList },
  { label: 'duplicate candidates', ids: ['absent', 'absent'], reason: invalidOverlap },
  { label: 'a written candidate', ids: ['one'], reason: invalidOverlap }
])('rejects $label before checking joined evidence or starting a session', async ({ ids, reason }) => {
  const request = {
    ...projectionChangesRequest(),
    mode: 'atomic-all-joined-witnessed' as const,
    joinedCommitReadId: '00000000-0000-4000-8000-000000000004',
    stagedLinks: [],
    joinMembershipFences: [{ aggregateType: 'Order', aggregateId: 'one', expectedRevision: null, targetDocumentIds: ['one'] }],
    absentCandidateDocumentIds: ids as readonly string[]
  };
  const detached = { targets: [], links: [], ownRecordSequence: null };
  const terminal = { version: 1, status: 'rejected', category: 'terminal', retryable: false };
  await expect(store.commitProjectionSourceCommit(request, detached)).resolves.toEqual({ ...terminal, reason });
  await expect(store.commitProjectionSourceCommit({ ...request, absentCandidateDocumentIds: ['absent'] }, detached)).resolves.toEqual({
    ...terminal,
    reason: 'Joined commit requires the original snapshot from this store.'
  });
  expect(startSession).not.toHaveBeenCalled();
});
