import { randomUUID } from 'node:crypto';
import { joinMembershipKey, type CommitProjectionSourceCommitRequest, type LoadProjectionSourceCommitSnapshotRequest,
  type ProjectionSourceCommitSnapshot } from '@redemeine/projection-runtime-core';
import type { StoredDocument } from './storedDocument';

type Documents<T> = ReadonlyMap<string, StoredDocument<T>>;

export function observeJoinedCommit<T>(scope: LoadProjectionSourceCommitSnapshotRequest, snapshot: ProjectionSourceCommitSnapshot<T>,
  documents: Documents<T>) {
  const targets = new Map(snapshot.targets.map(({ targetDocumentId }) => [targetDocumentId, documents.get(targetDocumentId)]));
  const memberships = new Map(snapshot.joinMemberships?.map((row) => [joinMembershipKey(row.aggregateType, row.aggregateId), row.revision]));
  const seedReadSet = scope.prepareSourceCommit && scope.joinSeedVersion === 1 && !snapshot.targets.some((target) => target.legacyOriginal);
  return { readId: randomUUID(), scope: structuredClone(scope), targets, memberships, seedReadSet };
}

export type JoinedCommitEvidence<T> = ReturnType<typeof observeJoinedCommit<T>>;

export function matchesJoinedCommit<T>(request: CommitProjectionSourceCommitRequest<T>, evidence: JoinedCommitEvidence<T>): boolean {
  const { scope, targets, memberships } = evidence;
  if (request.joinedCommitReadId !== evidence.readId
    || scope.projectionName !== request.projectionName || scope.projectionGeneration !== request.projectionGeneration
    || scope.progressStrategy !== request.progress.strategy || scope.joinSeedVersion !== request.joinSeedVersion
    || (request.progress.strategy === 'own_record' && scope.sourceId !== request.progress.source.sourceId)) return false;
  if (request.additionalWrites && request.progress.strategy !== 'none') {
    const identity = scope.changeIdentity;
    if (identity?.sourceId !== request.commit.streamId || identity.commitId !== request.commit.commitId
      || identity.commitSequence !== request.commit.commitSequence || identity.collection !== request.additionalWrites[0]?.collection) return false;
  }
  return request.finalDocuments.every(({ targetDocumentId }) => targets.has(targetDocumentId))
    && (request.absentCandidateDocumentIds ?? []).every((id) => targets.has(id) && targets.get(id) === undefined)
    && (request.joinMembershipFences ?? []).every((row) =>
      memberships.get(joinMembershipKey(row.aggregateType, row.aggregateId)) === row.expectedRevision);
}
