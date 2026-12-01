import { types } from 'node:util';
import { MAX_JOIN_TARGETS, MAX_JOIN_TURN_KEYS, type ProjectionJoinMembershipFence } from './joinMembership';
import {
  InvalidJoinSeedHistory, freezeJoinSeedProvenance, isJoinSeedProvenance, joinSeedDataField, readTransitionJoinSeeds, snapshotJoinSeedHistory,
  type JoinSeedEdge
} from './joinSeedProvenance';
import { hasSealedProjectionSeedWrites } from './projectionChangeCapture';
import type { ProjectionChangesAppend, ProjectionChangeTarget, ProjectionChangeTransition } from './projectionChanges';
import type { CommitProjectionSourceCommitRequest } from './sourceCommitStore';

function data<T extends object, K extends keyof T>(record: T, key: K): T[K] {
  if (!record || typeof record !== 'object') throw new InvalidJoinSeedHistory();
  return joinSeedDataField<T[K]>(record, key) as T[K];
}

function array<T>(value: readonly T[], max: number): readonly T[] {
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
    const seeds = data(fence, 'seeds');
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

/** Own only versioned seed write inputs before validation and any asynchronous store work. */
function snapshotProjectionSeedWrite<T>(request: CommitProjectionSourceCommitRequest<T>): CommitProjectionSourceCommitRequest<T> {
  if (request.joinSeedVersion !== 1 || hasSealedProjectionSeedWrites(request)) return request;
  const writes = data(request, 'additionalWrites');
  const fences = data(request, 'joinMembershipFences');
  const append = writes === undefined ? undefined : snapshotAppend(writes, request.finalDocuments.length, request.commit.events.length);
  const ownedFences = fences === undefined ? undefined : snapshotFences(fences);
  const { additionalWrites: _writes, joinMembershipFences: _fences, ...rest } = request;
  return { ...rest, ...(append === undefined ? {} : { additionalWrites: append }),
    ...(ownedFences === undefined ? {} : { joinMembershipFences: ownedFences }) };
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
