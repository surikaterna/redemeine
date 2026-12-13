import assert from 'node:assert/strict';
import type { CommitProjectionSourceCommitRequest, ProjectionSourceCommitSnapshot, ProjectionSourceCommitStorePort } from '@redemeine/projection-runtime-core';

export async function witnessFixtureTurn<T>(store: ProjectionSourceCommitStorePort<T>, request: CommitProjectionSourceCommitRequest<T>) {
  const { projectionName, projectionGeneration, commit, progress, additionalWrites, joinSeedVersion } = request;
  const original = await store.loadProjectionSourceCommitSnapshot({
    projectionName, projectionGeneration, progressStrategy: progress.strategy, joinMembership: 'set-v1',
    links: (request.joinMembershipFences ?? []).map(({ aggregateType, aggregateId }) => ({ aggregateType, aggregateId })),
    targetDocumentIds: [...request.finalDocuments.map(({ targetDocumentId }) => targetDocumentId), ...(request.absentCandidateDocumentIds ?? [])],
    ...(progress.strategy === 'own_record' ? { sourceId: progress.source.sourceId } : {}),
    ...(joinSeedVersion ? { joinSeedVersion, prepareSourceCommit: true } : {}),
    ...(additionalWrites ? { changeIdentity: { sourceId: commit.streamId, commitId: commit.commitId,
      commitSequence: commit.commitSequence, collection: additionalWrites[0].collection } } : {})
  });
  return original;
}

export function withFixtureWitness<T>(request: CommitProjectionSourceCommitRequest<T>, original: ProjectionSourceCommitSnapshot<T>) {
  assert(original.joinedCommitReadId);
  return Object.create(Object.getPrototypeOf(request), {
    ...Object.getOwnPropertyDescriptors(request),
    mode: { value: 'atomic-all-joined-witnessed', enumerable: true },
    joinedCommitReadId: { value: original.joinedCommitReadId, enumerable: true }
  }) as CommitProjectionSourceCommitRequest<T>;
}

export async function applyFixtureTurn<T>(store: ProjectionSourceCommitStorePort<T>, request: CommitProjectionSourceCommitRequest<T>) {
  const observed = await witnessFixtureTurn(store, request);
  return store.commitProjectionSourceCommit(withFixtureWitness(request, observed), observed);
}
