import { setTimeout as delay } from 'node:timers/promises';
import {
  isCanonicalProjectionUuid,
  isCompleteCommitRangeCapability,
  isProjectionJsonValue,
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
    // Unsupported shapes that cannot be cloned or validated fail the entire interval.
  }
  throw new Error('Recovery did not return the full valid contiguous interval within budget.');
}

function captureRecoveryCommits(
  result: ProjectionCompleteCommitRangeResult,
  request: ProjectionCompleteCommitRangeRequest,
  count: number
): readonly ProjectionSourceCommit[] | undefined {
  // Require data-only objects and dense arrays before cloning; never read accessor values.
  if (!isProjectionJsonValue(result)) return undefined;
  const captured: ProjectionCompleteCommitRangeResult = structuredClone(result);
  if (captured.status !== 'complete' || captured.hasMore !== false || captured.continuationAfterSequence !== request.throughSequence
    || !Array.isArray(captured.commits) || captured.commits.length !== count || captured.encodedByteLength > request.maxBytes) {
    return undefined;
  }
  // Isolate each commit even if the reader shared a payload object with another commit.
  const snapshot = { ...captured, commits: captured.commits.map((entry) => structuredClone(entry)) };
  if (!validateCompleteCommitRange(request, snapshot).valid
    || !snapshot.commits.every(({ commit }) =>
      Object.keys(commit.events).length === commit.events.length && hasLeanCommitIdentities(commit))) return undefined;
  return snapshot.commits.map(({ commit }) => commit);
}
