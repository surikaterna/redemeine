import { setTimeout as delay } from 'node:timers/promises';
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

async function fetchReadOnlyRange(
  reader: ProjectionCompleteCommitRangeReader,
  request: ProjectionCompleteCommitRangeRequest,
  timeoutMs: number,
  signal: AbortSignal
): Promise<ProjectionCompleteCommitRangeResult> {
  signal.throwIfAborted();
  const timer = new AbortController();
  const deadline = delay(timeoutMs, undefined, { signal: AbortSignal.any([signal, timer.signal]) }).then(
    () => {
      throw new Error('Recovery read timed out.');
    },
    (error: unknown) => {
      throw signal.aborted ? signal.reason : error;
    }
  );
  try {
    // The reader is read-only. Losing this race must neither inspect its result nor dispatch anything.
    return await Promise.race([
      deadline,
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return reader.readCompleteRange({ ...request });
      })
    ]);
  } finally {
    timer.abort();
  }
}

export async function readLeanRecoveryInterval(
  reader: ProjectionCompleteCommitRangeReader | undefined,
  request: ProjectionCompleteCommitRangeRequest,
  timeoutMs: number,
  signal: AbortSignal
): Promise<readonly ProjectionSourceCommit[]> {
  const { afterSequence, throughSequence, maxCommits, maxBytes } = request;
  const count = throughSequence - (afterSequence ?? -1);
  if (
    !isCanonicalProjectionUuid(request.sourceId) ||
    !Number.isSafeInteger(throughSequence) ||
    throughSequence < 0 ||
    (afterSequence !== null && (!Number.isSafeInteger(afterSequence) || afterSequence < 0)) ||
    !Number.isSafeInteger(maxCommits) ||
    count < 1 ||
    count > maxCommits ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1
  ) {
    throw new Error('Invalid or over-budget recovery interval.');
  }
  if (!reader || !isCompleteCommitRangeCapability(reader.capability)) {
    throw new Error('Recovery requires an unsliced complete-commit range reader for the configured partition.');
  }
  const result = await fetchReadOnlyRange(reader, request, timeoutMs, signal);
  signal.throwIfAborted();
  try {
    const commits = captureRecoveryCommits(result, request, count);
    if (commits) return commits;
  } catch {
    // Unsupported shapes that cannot be sealed or validated fail the entire interval.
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
  if (!validateCompleteCommitRange(request, result).valid) return undefined;
  const commits: ProjectionSourceCommit[] = [];
  for (let index = 0; index < result.commits.length; index++) {
    const { commit } = result.commits[index]!;
    if (!hasLeanCommitIdentities(commit)) return undefined;
    commits.push(commit);
  }
  return commits;
}
