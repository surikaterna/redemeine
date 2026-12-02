import {
  isCanonicalProjectionUuid,
  isCompleteCommitRangeCapability,
  type ProjectionCompleteCommitRangeReader,
  type ProjectionCompleteCommitRangeRequest,
  type ProjectionSourceCommit,
  validateCompleteCommitRange
} from '@redemeine/projection-runtime-core';
import { hasLeanCommitIdentities } from './tapewormDecoder';

export async function readLeanRecoveryInterval(
  reader: ProjectionCompleteCommitRangeReader | undefined,
  request: ProjectionCompleteCommitRangeRequest
): Promise<readonly ProjectionSourceCommit[]> {
  const { afterSequence, throughSequence, maxCommits, maxBytes } = request;
  const count = throughSequence - (afterSequence ?? -1);
  if (!isCanonicalProjectionUuid(request.sourceId)
    || !Number.isSafeInteger(throughSequence) || throughSequence < 0
    || (afterSequence !== null && (!Number.isSafeInteger(afterSequence) || afterSequence < 0))
    || !Number.isSafeInteger(maxCommits) || count < 1 || count > maxCommits
    || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error('Invalid or over-budget recovery interval.');
  }
  if (!reader || !isCompleteCommitRangeCapability(reader.capability)) {
    throw new Error('Recovery requires an unsliced complete-commit range reader for the configured partition.');
  }
  const result = await reader.readCompleteRange({ ...request });
  if (result.status !== 'complete' || result.hasMore !== false || result.continuationAfterSequence !== throughSequence
    || result.commits.length !== count || !validateCompleteCommitRange(request, result).valid
    || !result.commits.every(({ commit }) => hasLeanCommitIdentities(commit))) {
    throw new Error('Recovery did not return the full valid contiguous interval within budget.');
  }
  return structuredClone(result.commits.map(({ commit }) => commit));
}
