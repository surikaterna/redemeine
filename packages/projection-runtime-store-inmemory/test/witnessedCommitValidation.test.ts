import type { CommitProjectionSourceCommitRequest, LoadProjectionSourceCommitSnapshotRequest, ProjectionSourceCommitStorePort } from '@redemeine/projection-runtime-core';
import { createInMemoryJoinedSourceCommitStore, InMemoryProjectionStore } from '../src';

const sourceId = '00000000-0000-4000-8000-000000000001';
const source = { aggregateType: 'Order', aggregateId: 'one' };
const read: LoadProjectionSourceCommitSnapshotRequest = {
  projectionName: 'orders',
  projectionGeneration: 'v1',
  joinMembership: 'set-v1',
  targetDocumentIds: ['written', 'absent'],
  links: [source],
  progressStrategy: 'own_record',
  sourceId
};

async function setup() {
  const { store } = createInMemoryJoinedSourceCommitStore<{ value: number }>(read);
  const snapshot = await store.loadProjectionSourceCommitSnapshot(read);
  const request: CommitProjectionSourceCommitRequest<{ value: number }> = {
    version: 1,
    mode: 'atomic-all-joined-witnessed',
    projectionName: read.projectionName,
    projectionGeneration: read.projectionGeneration,
    joinedCommitReadId: snapshot.joinedCommitReadId!,
    commit: {
      streamId: sourceId,
      commitId: '00000000-0000-4000-8000-000000000002',
      commitSequence: 0,
      events: [
        {
          ...source,
          eventId: '00000000-0000-4000-8000-000000000003',
          eventIndex: 0,
          streamVersion: 0,
          type: 'Opened',
          payload: {},
          timestamp: '2026-09-22T00:00:00.000Z'
        }
      ]
    },
    finalDocuments: [{ targetDocumentId: 'written', expectedRevision: null, finalDocument: { value: 1 } }],
    stagedLinks: [],
    joinMembershipFences: [{ ...source, expectedRevision: null, targetDocumentIds: ['written'] }],
    absentCandidateDocumentIds: ['absent'],
    progress: { strategy: 'own_record', source: { sourceId, expectedSequence: null, finalSequence: 0 } }
  };
  return { store: store as ProjectionSourceCommitStorePort<{ value: number }>, snapshot, request };
}

const terminal = (reason: string) => ({ version: 1, status: 'rejected', category: 'terminal', retryable: false, reason });
const invalidList = 'Invalid joined candidate absence fences.';
const invalidOverlap = 'Duplicate or written joined candidate absence fence.';

test.each([
  { label: 'a string', ids: 'absent', reason: invalidList },
  { label: 'an array-like object', ids: { 0: 'absent', length: 1 }, reason: invalidList },
  { label: 'null', ids: null, reason: invalidList },
  { label: 'an empty list', ids: [], reason: invalidList },
  { label: 'duplicate candidates', ids: ['absent', 'absent'], reason: invalidOverlap },
  { label: 'a written candidate', ids: ['written'], reason: invalidOverlap }
])('rejects $label before checking joined evidence, without partial writes', async ({ ids, reason }) => {
  const { store, snapshot, request } = await setup();
  const malformed = { ...request, absentCandidateDocumentIds: ids as typeof request.absentCandidateDocumentIds };

  await expect(store.commitProjectionSourceCommit(malformed, snapshot)).resolves.toEqual(terminal(reason));
  await expect(store.commitProjectionSourceCommit(malformed)).resolves.toMatchObject({ status: 'rejected', category: 'terminal' });
  expect(await store.loadProjectionSourceCommitSnapshot(read)).toMatchObject({
    targets: snapshot.targets,
    joinMemberships: snapshot.joinMemberships,
    ownRecordSequence: null
  });
});

test('a valid candidate list still requires the exact original read and observed absences', async () => {
  const { store, snapshot, request } = await setup();
  const failure = terminal('Joined commit requires the original snapshot from this store.');

  await expect(store.commitProjectionSourceCommit(request, { ...snapshot })).resolves.toEqual(failure);
  const otherRead = await store.loadProjectionSourceCommitSnapshot(read);
  const foreign = (await setup()).snapshot;
  await expect(store.commitProjectionSourceCommit({ ...request, joinedCommitReadId: foreign.joinedCommitReadId }, foreign)).resolves.toEqual(failure);
  await expect(store.commitProjectionSourceCommit(request, otherRead)).resolves.toEqual(failure);
  await expect(store.commitProjectionSourceCommit({ ...request, absentCandidateDocumentIds: ['unobserved'] }, snapshot)).resolves.toEqual(failure);
  await expect(store.commitProjectionSourceCommit(request, snapshot)).resolves.toMatchObject({ status: 'committed' });
});

test('joined and legacy mutation surfaces are disjoint', async () => {
  const { store, snapshot, request } = await setup();
  for (const key of ['load', 'save', 'delete', 'clear', 'commitAtomic', 'commitAtomicMany', 'getCheckpoint',
    'getDedupeCheckpoint', 'resolveTarget', 'documents', 'getAll', 'getProjectionChanges']) {
    expect(key in store).toBe(false);
  }
  await expect(store.loadProjectionSourceCommitSnapshot({ ...read, projectionGeneration: 'wrong' })).rejects.toThrow(/registered/);
  await expect(store.commitProjectionSourceCommit({ ...request, mode: 'atomic-all' }, snapshot)).resolves.toMatchObject({ status: 'rejected' });
  await expect(new InMemoryProjectionStore().loadProjectionSourceCommitSnapshot(read)).rejects.toThrow(/createInMemoryJoinedSourceCommitStore/);
});
