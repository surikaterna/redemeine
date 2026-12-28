import { isCanonicalProjectionUuid } from '@redemeine/projection-runtime-core';
import type { CleanPause, LeanProjectionRabbitCleanPauseKind, RetryHead, RetryInterval } from './leanRabbitContracts';

export function isCleanGreenfieldPause(kind: unknown): kind is LeanProjectionRabbitCleanPauseKind {
  return kind === 'recovery' || kind === 'terminal' || kind === 'retry_exhausted' || kind === 'settlement_uncertain';
}

function invalid(): never {
  throw new Error('Invalid greenfield owner pause.');
}

// Take only own data fields. In particular, never retain an accessor or a caller-owned retry identity across confirmation.
function fields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  if (allowed.some((key) => key in value && !Object.hasOwn(value, key))) invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) invalid();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) invalid();
    result[key] = descriptor.value;
  }
  return result;
}

function sequence(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) invalid();
  return value;
}

function snapshotHead(value: unknown): RetryHead {
  const { streamId, commitId, commitSequence } = fields(value, ['streamId', 'commitId', 'commitSequence']);
  if (!isCanonicalProjectionUuid(streamId) || !isCanonicalProjectionUuid(commitId)) invalid();
  return Object.freeze({ streamId, commitSequence: sequence(commitSequence), commitId });
}

function snapshotInterval(value: unknown, head: RetryHead): RetryInterval {
  const interval = fields(value, ['firstSequence', 'throughSequence', 'digest']);
  const firstSequence = sequence(interval.firstSequence);
  const throughSequence = sequence(interval.throughSequence);
  if (firstSequence > head.commitSequence || throughSequence < head.commitSequence) invalid();
  const { digest } = interval;
  if (typeof digest !== 'string' || digest.length !== 43 || Buffer.from(digest, 'base64url').toString('base64url') !== digest) invalid();
  return Object.freeze({ firstSequence, throughSequence, digest });
}

export function snapshotCleanPause(value: unknown): CleanPause {
  if (isCleanGreenfieldPause(value)) return value;
  const state = fields(value, ['kind', 'reason', 'recoveryRequired', 'retryHead', 'retryInterval', 'paused']);
  const { kind, recoveryRequired } = state;
  if (kind === 'redelivery') {
    if ('reason' in state || 'recoveryRequired' in state || 'retryInterval' in state) invalid();
    const retryHead = snapshotHead(state.retryHead);
    if (!('paused' in state)) return Object.freeze({ kind, retryHead });
    const { paused } = state;
    if (!isCleanGreenfieldPause(paused) || paused === 'recovery') invalid();
    return Object.freeze({ kind, retryHead, paused });
  }
  if ('paused' in state) invalid();
  if (!isCleanGreenfieldPause(kind) || recoveryRequired !== true) invalid();
  if ('reason' in state && typeof state.reason !== 'string') invalid();
  if ('retryInterval' in state) {
    if (kind !== 'recovery') invalid();
    const retryHead = snapshotHead(state.retryHead);
    return Object.freeze({ kind, recoveryRequired, retryHead, retryInterval: snapshotInterval(state.retryInterval, retryHead) });
  }
  if ('retryHead' in state) return Object.freeze({ kind, recoveryRequired, retryHead: snapshotHead(state.retryHead) });
  if (kind !== 'terminal' && kind !== 'settlement_uncertain') invalid();
  return Object.freeze({ kind, recoveryRequired });
}
