import { types } from 'node:util';
import { MAX_JOIN_TARGETS, MAX_JOIN_TURN_KEYS, type ProjectionJoinMembershipFence } from './joinMembership';
import {
  InvalidJoinSeedHistory, freezeJoinSeedProvenance, isJoinSeedProvenance, joinSeedDataField, readOptionalJoinSeedField,
  readTransitionJoinSeeds, snapshotJoinSeedHistory,
  type JoinSeedEdge
} from './joinSeedProvenance';
import { hasSealedProjectionSeedWrites, isSealedProjectionCaptureRequest } from './projectionChangeCapture';
import type { ProjectionChangesAppend, ProjectionChangeTarget, ProjectionChangeTransition } from './projectionChanges';
import type { CommitProjectionSourceCommitRequest } from './sourceCommitStore';

function data<T extends object, K extends keyof T>(record: T, key: K): T[K] {
  if (!record || typeof record !== 'object') throw new InvalidJoinSeedHistory();
  return joinSeedDataField<T[K]>(record, key) as T[K];
}

function array<T>(value: readonly T[], max = Infinity): readonly T[] {
  if (types.isProxy(value) || !Array.isArray(value) || value.length > max) throw new InvalidJoinSeedHistory();
  return value;
}

function entry<T>(values: readonly T[], index: number): T {
  const value = joinSeedDataField<T>(values, index);
  if (value === undefined) throw new InvalidJoinSeedHistory();
  return value;
}

function snapshotTransition(transition: ProjectionChangeTransition): ProjectionChangeTransition {
  const seeds = readTransitionJoinSeeds(transition);
  // Don't canonicalize away unsupported fields before validation.
  if (Object.keys(transition).some((key) => !['eventId', 'eventIndex', 'changeType', 'patch', 'joinSeeds'].includes(key))) {
    throw new InvalidJoinSeedHistory();
  }
  return Object.freeze({ eventId: data(transition, 'eventId'), eventIndex: data(transition, 'eventIndex'),
    changeType: data(transition, 'changeType'), patch: data(transition, 'patch'),
    ...(seeds === undefined ? {} : { joinSeeds: snapshotJoinSeedHistory(seeds) }) });
}

function snapshotAppend(writes: NonNullable<CommitProjectionSourceCommitRequest['additionalWrites']>, documents: number, events: number) {
  if (array(writes, 1).length !== 1) throw new InvalidJoinSeedHistory();
  const append = entry(writes, 0);
  const targets = array(data(append, 'targets'), documents);
  const owned = Object.freeze(Array.from({ length: targets.length }, (_, index): ProjectionChangeTarget => {
    const target = entry(targets, index);
    const transitions = array(data(target, 'transitions'), events);
    return Object.freeze({ targetDocumentId: data(target, 'targetDocumentId'), transitions: Object.freeze(
      Array.from({ length: transitions.length }, (_, offset) => snapshotTransition(entry(transitions, offset)))) });
  }));
  const captured: ProjectionChangesAppend = Object.freeze({ kind: data(append, 'kind'), collection: data(append, 'collection'), targets: owned });
  return Object.freeze([captured] as const);
}

function snapshotFences(input: readonly ProjectionJoinMembershipFence[]) {
  const fences = array(input, MAX_JOIN_TURN_KEYS);
  let remaining = MAX_JOIN_TURN_KEYS;
  return Object.freeze(Array.from({ length: fences.length }, (_, index): ProjectionJoinMembershipFence => {
    const fence = entry(fences, index);
    const seeds = readOptionalJoinSeedField(fence, 'seeds') as ProjectionJoinMembershipFence['seeds'];
    const captured = {
      aggregateType: data(fence, 'aggregateType'), aggregateId: data(fence, 'aggregateId'),
      expectedRevision: data(fence, 'expectedRevision'), targetDocumentIds: data(fence, 'targetDocumentIds')
    };
    if (seeds === undefined) return Object.freeze(captured);
    const ids = array(captured.targetDocumentIds, MAX_JOIN_TARGETS);
    const edges = array(seeds, Math.min(ids.length, remaining));
    remaining -= edges.length;
    return Object.freeze({ ...captured, targetDocumentIds: Object.freeze(Array.from({ length: ids.length }, (_, offset) => entry(ids, offset))),
      seeds: Object.freeze(Array.from({ length: edges.length }, (_, offset): JoinSeedEdge => {
      const edge = entry(edges, offset);
      const provenance = data(edge, 'provenance');
      if (!isJoinSeedProvenance(provenance) || Object.keys(edge).length !== 2) throw new InvalidJoinSeedHistory();
      return Object.freeze({ targetDocumentId: data(edge, 'targetDocumentId'), provenance: freezeJoinSeedProvenance(provenance) });
    })) });
  }));
}

function copyRequestFields<T>(request: CommitProjectionSourceCommitRequest<T>): CommitProjectionSourceCommitRequest<T> {
  for (const field of Object.values(Object.getOwnPropertyDescriptors(request))) {
    if (field.enumerable && !('value' in field)) throw new InvalidJoinSeedHistory();
  }
  for (const key of Object.getOwnPropertySymbols(request)) {
    const field = Object.getOwnPropertyDescriptor(request, key);
    if (field?.enumerable && !('value' in field)) throw new InvalidJoinSeedHistory();
  }
  return { ...request };
}

/** Capture seed metadata containers, not the caller-owned document or patch values. */
function snapshotProjectionSeedWrite<T>(request: CommitProjectionSourceCommitRequest<T>): CommitProjectionSourceCommitRequest<T> {
  if (hasSealedProjectionSeedWrites(request) || (isSealedProjectionCaptureRequest(request) && request.joinSeedVersion === undefined)) {
    return request;
  }
  const outerProxy = types.isProxy(request);
  const version = readOptionalJoinSeedField(request, 'joinSeedVersion', outerProxy);
  // Transparent proxies can still forward ordinary writes; never use one to capture seed metadata.
  if (outerProxy && version !== undefined) throw new InvalidJoinSeedHistory();
  const writes = readOptionalJoinSeedField(request, 'additionalWrites', outerProxy) as typeof request.additionalWrites;
  const fences = readOptionalJoinSeedField(request, 'joinMembershipFences', outerProxy) as typeof request.joinMembershipFences;
  if (version !== 1) return request;
  const append = writes === undefined ? undefined : snapshotAppend(writes,
    array(data(request, 'finalDocuments')).length, array(data(data(request, 'commit'), 'events')).length);
  const ownedFences = fences === undefined ? undefined : snapshotFences(fences);
  const captured = copyRequestFields(request);
  if (append !== undefined) captured.additionalWrites = append;
  if (ownedFences !== undefined) captured.joinMembershipFences = ownedFences;
  return captured;
}

export function prepareProjectionSeedWrite<T>(request: CommitProjectionSourceCommitRequest<T>):
  CommitProjectionSourceCommitRequest<T> | string {
  try {
    return snapshotProjectionSeedWrite(request);
  } catch (error) {
    if (!(error instanceof InvalidJoinSeedHistory)) throw error;
    return error.message;
  }
}
