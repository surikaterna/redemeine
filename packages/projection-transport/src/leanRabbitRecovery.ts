import {
  isCanonicalProjectionUuid,
  isCompleteCommitRangeCapability,
  ownProjectionJson,
  type ProjectionCompleteCommitRangeReader,
  type ProjectionCompleteCommitRangeRequest,
  type ProjectionCompleteCommitRangeResult,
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
  try {
    const commits = captureRecoveryCommits(result, request, count);
    if (commits) return commits;
  } catch {
    // Unsupported shapes that cannot be cloned or validated fail the entire interval.
  }
  throw new Error('Recovery did not return the full valid contiguous interval within budget.');
}

function captureRecoveryCommits(
  result: ProjectionCompleteCommitRangeResult,
  request: ProjectionCompleteCommitRangeRequest,
  count: number
): readonly ProjectionSourceCommit[] | undefined {
  // The lean reader transfers the result and all aliases. Nothing is dispatched until the whole interval is checked.
  if (!ownProjectionJson(result) || result.status !== 'complete' || result.hasMore !== false
    || result.continuationAfterSequence !== request.throughSequence
    || !Array.isArray(result.commits) || result.commits.length !== count || result.encodedByteLength > request.maxBytes) {
    return undefined;
  }
  if (!validateCompleteCommitRange(request, result).valid
    || !result.commits.every(({ commit }) =>
      Object.keys(commit.events).length === commit.events.length && hasLeanCommitIdentities(commit))) return undefined;
  return result.commits.map(({ commit }) => commit);
}
