import assert from 'node:assert/strict';
import type { CommitProjectionSourceCommitRequest, ProjectionSourceCommitStorePort } from '@redemeine/projection-runtime-core';

export async function witnessJoinedTurn<T>(store: ProjectionSourceCommitStorePort<T>, request: CommitProjectionSourceCommitRequest<T>) {
  const { projectionName, projectionGeneration, commit, progress, additionalWrites, joinSeedVersion } = request;
  const original = await store.loadProjectionSourceCommitSnapshot({
    projectionName, projectionGeneration, progressStrategy: progress.strategy, joinMembership: 'set-v1',
    links: request.joinMembershipFences ?? [],
    targetDocumentIds: [...request.finalDocuments.map(({ targetDocumentId }) => targetDocumentId), ...(request.absentCandidateDocumentIds ?? [])],
    ...(progress.strategy === 'own_record' ? { sourceId: progress.source.sourceId } : {}),
    ...(joinSeedVersion ? { joinSeedVersion, prepareSourceCommit: true } : {}),
    ...(additionalWrites ? { changeIdentity: { sourceId: commit.streamId, commitId: commit.commitId,
      commitSequence: commit.commitSequence, collection: additionalWrites[0].collection } } : {})
  });
  assert(original.joinedCommitReadId);
  return () => store.commitProjectionSourceCommit({
    ...request, mode: 'atomic-all-joined-witnessed', joinedCommitReadId: original.joinedCommitReadId!
  }, original);
}
