import { ownProjectionJson, type ProjectionJsonObject, type ProjectionSourceCommit, validateProjectionSourceCommit } from '@redemeine/projection-runtime-core';
import type { IBaseEvent, ICommit } from 'tapeworm';
import type { RabbitRejectionCategory } from './rabbitContracts';

export interface TapewormProjectionEvent extends IBaseEvent {
  aggregateType: string;
  aggregateId: string;
  payload: ProjectionJsonObject;
  timestamp: string;
  headers?: ProjectionJsonObject;
  metadata?: ProjectionJsonObject;
}

export interface TapewormProjectionCommit extends ICommit<TapewormProjectionEvent> {
  headers?: ProjectionJsonObject;
  metadata?: ProjectionJsonObject;
}

export type DecodeTapewormCommitResult =
  | { status: 'valid'; commit: ProjectionSourceCommit }
  | { status: 'malformed'; reason: string; category: RabbitRejectionCategory };

function malformed(reason: string): DecodeTapewormCommitResult {
  return { status: 'malformed', category: 'malformed', reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toSourceCommit(wire: Record<string, unknown>): unknown {
  const events = Array.isArray(wire.events)
    ? wire.events.map((candidate, eventIndex) => {
        if (!isRecord(candidate)) return candidate;
        return {
          eventId: candidate.id,
          eventIndex,
          streamVersion: candidate.version,
          aggregateType: candidate.aggregateType,
          aggregateId: candidate.aggregateId,
          type: candidate.type,
          payload: candidate.payload,
          timestamp: candidate.timestamp,
          ...('headers' in candidate ? { headers: candidate.headers } : {}),
          ...('metadata' in candidate ? { metadata: candidate.metadata } : {})
        };
      })
    : wire.events;
  return {
    streamId: wire.streamId,
    commitId: wire.id,
    commitSequence: wire.commitSequence,
    events,
    ...('headers' in wire ? { headers: wire.headers } : {}),
    ...('metadata' in wire ? { metadata: wire.metadata } : {})
  };
}

export function decodeTapewormProjectionCommit(candidate: unknown, expectedMessageId?: string, expectedPartitionId?: string): DecodeTapewormCommitResult {
  return decode(candidate, expectedMessageId, expectedPartitionId, false);
}

/** Lean Rabbit owns the fresh JSON.parse value and transfers the normalized graph to dispatch. */
export function decodeOwnedTapewormProjectionCommit(
  candidate: unknown,
  expectedMessageId: string | undefined,
  expectedPartitionId: string
): DecodeTapewormCommitResult {
  return decode(candidate, expectedMessageId, expectedPartitionId, true);
}

function decode(
  candidate: unknown,
  expectedMessageId: string | undefined,
  expectedPartitionId: string | undefined,
  owned: boolean
): DecodeTapewormCommitResult {
  if (!isRecord(candidate)) return malformed('Commit wire must be an object.');
  if (expectedPartitionId !== undefined && candidate.partitionId !== expectedPartitionId) {
    return { status: 'malformed', category: 'wrong_partition', reason: 'Commit partitionId does not match the queue partition.' };
  }
  if (expectedMessageId === undefined || expectedMessageId.length === 0) {
    return malformed('Rabbit messageId is required.');
  }
  if (candidate.id !== expectedMessageId) {
    return malformed('Rabbit messageId must equal the Tapeworm commit id.');
  }
  const decoded = toSourceCommit(candidate);
  if (owned && !ownProjectionJson(decoded)) return malformed('Commit must contain plain JSON data.');
  const validation = validateProjectionSourceCommit(decoded);
  if (!validation.valid) return malformed(`Invalid Tapeworm commit: ${validation.issues.join(',')}`);
  if (expectedPartitionId !== undefined && !hasLeanCommitIdentities(validation.value)) {
    return malformed('Commit contains invalid event identities or versions.');
  }
  return { status: 'valid', commit: validation.value };
}

export function hasLeanCommitIdentities(commit: ProjectionSourceCommit): boolean {
  const seen = new Set<string>();
  for (let index = 0; index < commit.events.length; index++) {
    const event = commit.events[index]!;
    if (seen.has(event.eventId) || !Number.isSafeInteger(event.streamVersion)) return false;
    seen.add(event.eventId);
    if ([event.aggregateId, event.aggregateType, event.type].some((identity) => /\p{Surrogate}/u.test(identity))) return false;
  }
  return true;
}
