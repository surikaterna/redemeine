import { createHash } from 'node:crypto';
import type { LeanProjectionRabbitPause, RetryHead, RetryInterval } from './leanRabbitContracts';

export function retryIdentity({ streamId, commitSequence, commitId }: RetryHead): RetryHead {
  // JSON admits -0; the handoff identity has a single canonical zero.
  return Object.freeze({ streamId, commitSequence: commitSequence === 0 ? 0 : commitSequence, commitId });
}

// Only called on a validated, contiguous interval. Bind every ordered identity without retaining bodies or a growing list.
function identifyInterval(commits: readonly RetryHead[]): RetryInterval {
  const hash = createHash('sha256');
  for (const { streamId, commitSequence, commitId } of commits) hash.update(`${streamId}:${commitSequence}:${commitId}\n`);
  return Object.freeze({
    firstSequence: commits[0]!.commitSequence || 0,
    throughSequence: commits[commits.length - 1]!.commitSequence || 0,
    digest: hash.digest('base64url')
  });
}

export function matchesHead(head: RetryHead, commit: RetryHead): boolean {
  return commit.streamId === head.streamId && commit.commitSequence === head.commitSequence && commit.commitId === head.commitId;
}

export function requireRecoveryIdentities(pause: LeanProjectionRabbitPause | undefined, commits: readonly RetryHead[]): void {
  const { retryHead, retryInterval } = pause ?? {};
  if (retryHead && !commits.some((commit) => matchesHead(retryHead, commit))) {
    throw new Error('Recovery must include the exact retry head.');
  }
  if (!retryInterval) return;
  const candidate = identifyInterval(commits);
  if (
    candidate.firstSequence !== retryInterval.firstSequence ||
    candidate.throughSequence !== retryInterval.throughSequence ||
    candidate.digest !== retryInterval.digest
  ) {
    throw new Error('Recovery must repeat the exact interrupted interval.');
  }
}

export function recoveryPause(
  current: LeanProjectionRabbitPause | undefined,
  interrupted?: { commits: readonly RetryHead[]; failed: RetryHead }
): LeanProjectionRabbitPause {
  const retryHead = current?.retryHead ?? (interrupted && retryIdentity(interrupted.failed));
  const retryInterval = current?.retryInterval ?? (interrupted && identifyInterval(interrupted.commits));
  return {
    kind: 'recovery',
    reason: 'Requested recovery interval has not completed.',
    ...(retryHead && { recoveryRequired: true, retryHead }),
    ...(retryInterval && { retryInterval })
  };
}
