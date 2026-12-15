import { isDeepStrictEqual } from 'node:util';
import type {
  CommitProjectionSourceCommitRequest,
  ProjectionChangeTransition,
  ProjectionJoinMembership,
  ProjectionJoinSource,
  ProjectionSourceCommit,
  ProjectionSourceCommitSnapshot,
  ProjectionSourceCommitStatePatch,
  ProjectionSourceEvent,
  ProjectionUuidBase64Url22
} from '@redemeine/projection-runtime-core';
import {
  captureProjectionSourceEvent,
  isCanonicalProjectionUuid,
  isCertifiedProjectionSnapshotJson,
  isNativeProjectionCaptureSnapshot,
  isOwnedProjectionState,
  isPortableProjectionChangeJson,
  joinMembershipKey,
  MISSING_PROJECTION_CHANGES_HISTORY,
  ProjectionJoinCapacityError,
  ProjectionJoinMembershipValidationError,
  projectionUuidToBase64Url22,
  sealProjectionCaptureRequest
} from '@redemeine/projection-runtime-core';
import { produce, type Draft } from 'immer';
import { linksByKey, routeEvent, type RoutedEvent, type SetRoutingEntry } from './projectionCommitRouting';
import { JoinMembershipStaging, membershipFences, routeStagedSetEvent } from './joinMembershipReduction';
import { createReductionContext, indexedJoinSeedEdges, type ReductionLinks } from './projectionReductionLinks';
import { runProjectionVisit } from './projectionVisit';
import { JoinSeedEvent, NeedsJoinSeedMemberships, NeedsJoinSeeds, type JoinSeedInput, type JoinSeedInputs } from './joinSeedReduction';
import { discoverSiblingKeys } from './joinSeedSiblingDiscovery';
import type { ProjectionCommitDefinitionInput } from './commitRegistrationContracts';

export type ProjectionReductionResult<TState> =
  | { status: 'planned'; request: CommitProjectionSourceCommitRequest<TState> }
  | { status: 'deduplicated' }
  | { status: 'needs_snapshot'; targetIds: readonly string[]; links: readonly ProjectionJoinSource[]; siblingLinks?: readonly ProjectionJoinSource[] }
  | { status: 'needs_join_seeds'; inputs: readonly JoinSeedInput[] }
  | { status: 'terminal'; reason: string; invalidMembershipInput?: true }
  | { status: 'membership_capacity'; reason: string };

interface ReducedDocument<TState> {
  state: TState;
  revision: number | null;
  absent: boolean;
  transitions: ProjectionChangeTransition[];
  patchFallback?: Extract<ProjectionSourceCommitStatePatch, { kind: 'full' }>['reason'];
  legacyOriginal?: ProjectionSourceCommitSnapshot<TState>['targets'][number]['legacyOriginal'];
}

interface ReductionState<TState> extends ReductionLinks {
  documents: Map<string, ReducedDocument<TState>>;
  changeFeed?: string;
  validation?: ProjectionStateValidation;
  nativeSnapshot?: ProjectionSourceCommitSnapshot<TState>;
  previouslyAppliedTarget?: boolean;
  touched: Set<string>;
  joinedCommitReadId?: string;
  setEvents?: readonly (SetRoutingEntry<TState> | null)[];
  seeds?: JoinSeedInputs;
  commit: ProjectionSourceCommit;
  snapshotTargets: ReadonlyMap<string, ProjectionSourceCommitSnapshot<TState>['targets'][number]>;
  missingTargets: Set<string>;
  probeSiblings?: boolean;
  siblingLinks?: readonly ProjectionJoinSource[];
}

export interface ProjectionStateValidation {
  readonly load?: boolean;
  readonly changes?: boolean;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function canApplyToTarget<TState>(
  definition: ProjectionCommitDefinitionInput<TState>,
  snapshot: ProjectionSourceCommitSnapshot<TState>,
  targetId: string,
  sourceKey: ProjectionUuidBase64Url22,
  sequence: number
): boolean {
  if (definition.deduplication.strategy !== 'in_document') return true;
  const marker = snapshot.targets.find((target) => target.targetDocumentId === targetId)?.sourceProgress[sourceKey];
  return marker === undefined || sequence > marker;
}

function getDocument<TState>(
  definition: ProjectionCommitDefinitionInput<TState>,
  reduction: ReductionState<TState>,
  targetId: string
): ReducedDocument<TState> | null {
  const existing = reduction.documents.get(targetId);
  if (existing) return existing;
  const target = reduction.snapshotTargets.get(targetId);
  if (!target) {
    reduction.missingTargets.add(targetId);
    return null;
  }
  const document = createReducedDocument(definition, reduction, target);
  reduction.documents.set(targetId, document);
  return document;
}

function createReducedDocument<TState>(
  definition: ProjectionCommitDefinitionInput<TState>,
  reduction: ReductionState<TState>,
  target: ProjectionSourceCommitSnapshot<TState>['targets'][number]
): ReducedDocument<TState> {
  const absent = target.state === null && target.revision === null && target.legacyOriginal === undefined;
  const initialize = reduction.memberships || reduction.changeFeed !== undefined ? absent : target.state === null;
  if (!absent && (reduction.validation?.load || reduction.validation?.changes) && !isPortableProjectionChangeJson(target.state)) {
    throw new Error('Projection change snapshot must be portable JSON.');
  }
  const owned = reduction.nativeSnapshot || isOwnedProjectionState(target.state) || isCertifiedProjectionSnapshotJson(target.state);
  return {
    // Set-mode and recorded turns distinguish stored JSON null from a missing document.
    state: initialize ? definition.initialState(target.targetDocumentId) : owned ? (target.state as TState) : clone(target.state as TState),
    revision: target.revision,
    absent,
    transitions: [],
    ...(initialize && !absent ? { patchFallback: 'unrepresentable-patch' } : {}),
    ...(target.legacyOriginal ? { legacyOriginal: target.legacyOriginal } : {})
  };
}

function createProgress<TState>(
  definition: ProjectionCommitDefinitionInput<TState>,
  commit: ProjectionSourceCommit,
  snapshot: ProjectionSourceCommitSnapshot<TState>,
  targetIds: readonly string[],
  sourceKey: ProjectionUuidBase64Url22,
  baselineSequence?: number
): CommitProjectionSourceCommitRequest<TState>['progress'] {
  const strategy = definition.deduplication;
  if (strategy.strategy === 'none') return { strategy: 'none' };
  if (strategy.strategy === 'own_record') {
    return {
      strategy: 'own_record',
      source: {
        sourceId: commit.streamId,
        expectedSequence: snapshot.ownRecordSequence,
        finalSequence: commit.commitSequence,
        ...(snapshot.ownRecordSequence === null && baselineSequence !== undefined ? { baselineSequence } : {})
      },
      ...(strategy.warnings ? { warnings: strategy.warnings } : {})
    };
  }
  return {
    strategy: 'in_document',
    targets: targetIds.map((targetDocumentId) => {
      const expected = snapshot.targets.find((target) => target.targetDocumentId === targetDocumentId)?.sourceProgress ?? {};
      return { targetDocumentId, expected, final: { ...expected, [sourceKey]: commit.commitSequence } };
    }),
    ...(strategy.warnings ? { warnings: strategy.warnings } : {})
  };
}

function needsSnapshot<TState>(reduction: ReductionState<TState>): ProjectionReductionResult<TState> | null {
  if (reduction.missingTargets.size === 0 && reduction.missingLinks.size === 0) return null;
  return {
    status: 'needs_snapshot',
    targetIds: [...reduction.missingTargets].sort(),
    links: [...reduction.missingLinks.values()],
    ...(reduction.siblingLinks?.length ? { siblingLinks: reduction.siblingLinks } : {})
  };
}

function seedEventFor<TState>(
  definition: ProjectionCommitDefinitionInput<TState>,
  reduction: ReductionState<TState>,
  routed: RoutedEvent<TState>,
  target: string,
  event: ProjectionSourceEvent
): JoinSeedEvent<TState> | undefined {
  if (!reduction.seeds || !reduction.memberships || !definition.joinInitializers) return undefined;
  return new JoinSeedEvent(
    {
      event,
      commit: reduction.commit,
      target,
      edges: indexedJoinSeedEdges(reduction.memberships.rows, target),
      initializers: definition.joinInitializers,
      seeds: reduction.seeds
    },
    routed.savedMembers !== undefined
  );
}

function applyHandler<TState>(
  definition: ProjectionCommitDefinitionInput<TState>,
  reduction: ReductionState<TState>,
  document: ReducedDocument<TState>,
  routed: RoutedEvent<TState>,
  targetId: string,
  sourceEvent: ProjectionSourceEvent,
  creating: boolean,
  attached?: Set<string>
): ProjectionChangeTransition | undefined {
  const seedEvent = seedEventFor(definition, reduction, routed, targetId, sourceEvent);
  const recipe = (draft: Draft<TState>): void =>
    runProjectionVisit(
      draft,
      routed.event,
      routed.handler,
      createReductionContext(reduction, targetId, attached, seedEvent),
      seedEvent,
      definition.hooks?.afterEach
    );
  if (document.patchFallback) {
    document.state = produce(document.state, recipe);
    return undefined;
  }
  const captured = captureProjectionSourceEvent(
    document.state,
    sourceEvent,
    recipe,
    creating,
    reduction.nativeSnapshot ? { snapshot: reduction.nativeSnapshot, targetId } : undefined,
    seedEvent ? { seedProvenance: () => seedEvent.applied } : undefined
  );
  document.state = captured.state;
  return captured.transition;
}

function applyTargetEvent<TState>(
  definition: ProjectionCommitDefinitionInput<TState>,
  reduction: ReductionState<TState>,
  document: ReducedDocument<TState>,
  routed: RoutedEvent<TState>,
  targetId: string,
  sourceEvent: ProjectionSourceEvent
): void {
  const creating = document.absent && !reduction.touched.has(targetId);
  const before = document.state;
  const attached = routed.savedMembers && !routed.savedMembers.has(targetId) ? new Set<string>() : undefined;
  const transition = applyHandler(definition, reduction, document, routed, targetId, sourceEvent, creating, attached);
  if (creating && attached && !attached.size && isDeepStrictEqual(before, document.state)) {
    document.state = before;
    return;
  }
  reduction.touched.add(targetId);
  if (reduction.validation?.changes && (creating || !Object.is(before, document.state)) && !isPortableProjectionChangeJson(document.state)) {
    throw new Error('Projection change final document must be portable JSON.');
  }
  if (transition) document.transitions.push(transition);
  else {
    if (reduction.changeFeed !== undefined) throw new Error('Projection changes require immutable portable JSON state.');
    document.patchFallback ??= 'nonportable-state';
    document.transitions.length = 0;
  }
}

function applyEvents<TState>(
  definition: ProjectionCommitDefinitionInput<TState>,
  commit: ProjectionSourceCommit,
  snapshot: ProjectionSourceCommitSnapshot<TState>,
  reduction: ReductionState<TState>,
  sourceKey: ProjectionUuidBase64Url22
): void {
  for (let index = 0; index < commit.events.length; index++) {
    const sourceEvent = commit.events[index]!;
    const entry = reduction.setEvents?.[index];
    const routed = reduction.memberships
      ? entry && routeStagedSetEvent(entry, reduction.memberships.rows)
      : routeEvent(definition, sourceEvent, reduction.links);
    if (!routed) continue;
    if (reduction.memberships) {
      if (routed.savedMembers) reduction.membershipReads.add(joinMembershipKey(routed.event.aggregateType, routed.event.aggregateId));
      for (const id of routed.targetIds) if (!reduction.snapshotTargets.has(id)) reduction.missingTargets.add(id);
      if (reduction.missingTargets.size) return;
    }
    applyRoutedTargets(definition, snapshot, reduction, sourceKey, routed, sourceEvent);
    if (reduction.previouslyAppliedTarget) return;
    reduction.memberships?.finishEvent();
  }
}

function applyRoutedTargets<TState>(
  definition: ProjectionCommitDefinitionInput<TState>,
  snapshot: ProjectionSourceCommitSnapshot<TState>,
  reduction: ReductionState<TState>,
  sourceKey: ProjectionUuidBase64Url22,
  routed: RoutedEvent<TState>,
  event: ProjectionSourceEvent
): void {
  for (const [index, targetId] of routed.targetIds.entries()) {
    if (!canApplyToTarget(definition, snapshot, targetId, sourceKey, reduction.commit.commitSequence)) {
      if (reduction.changeFeed === undefined) continue;
      reduction.previouslyAppliedTarget = true;
      return;
    }
    const document = getDocument(definition, reduction, targetId);
    if (!document) continue;
    try {
      applyTargetEvent(definition, reduction, document, routed, targetId, event);
    } catch (error) {
      if (error instanceof NeedsJoinSeedMemberships && reduction.probeSiblings && reduction.memberships && index + 1 < routed.targetIds.length) {
        reduction.siblingLinks = discoverSiblingKeys(
          reduction.memberships,
          routed,
          index + 1,
          (id) => (reduction.documents.get(id) ?? createReducedDocument(definition, reduction, reduction.snapshotTargets.get(id)!)).state,
          (id) => seedEventFor(definition, reduction, routed, id, event)!
        );
      }
      throw error;
    }
  }
}

function createRequest<TState>(
  definition: ProjectionCommitDefinitionInput<TState>,
  generation: string,
  commit: ProjectionSourceCommit,
  snapshot: ProjectionSourceCommitSnapshot<TState>,
  reduction: ReductionState<TState>,
  sourceKey: ProjectionUuidBase64Url22,
  baselineSequence?: number
): CommitProjectionSourceCommitRequest<TState> {
  const targetIds = [...reduction.touched].sort();
  const absentCandidateDocumentIds = reduction.memberships
    ? [...reduction.documents]
        .filter(([id, document]) => document.absent && !reduction.touched.has(id))
        .map(([id]) => id)
        .sort()
    : [];
  const finalDocuments = targetIds.map((targetDocumentId) => {
    const document = reduction.documents.get(targetDocumentId);
    if (!document) throw new Error(`Missing reduced document ${targetDocumentId}.`);
    return {
      targetDocumentId,
      expectedRevision: document.revision,
      finalDocument: document.state,
      statePatch: document.patchFallback
        ? { kind: 'full' as const, reason: document.patchFallback }
        : { kind: 'ordered' as const, transitions: document.transitions },
      ...(document.legacyOriginal ? { legacyOriginal: document.legacyOriginal } : {})
    };
  });
  return sealProjectionCaptureRequest({
    version: 1,
    mode: reduction.memberships ? 'atomic-all-joined-witnessed' : 'atomic-all',
    projectionName: definition.name,
    projectionGeneration: generation,
    ...(reduction.joinedCommitReadId ? { joinedCommitReadId: reduction.joinedCommitReadId } : {}),
    commit,
    finalDocuments,
    stagedLinks: [...reduction.stagedLinks.values()],
    ...(reduction.memberships
      ? { joinMembershipFences: membershipFences([...reduction.membershipReads].sort().map((key) => reduction.memberships!.rows.get(key)!)) }
      : {}),
    ...(absentCandidateDocumentIds.length ? { absentCandidateDocumentIds } : {}),
    ...(reduction.seeds ? { joinSeedVersion: 1 } : {}),
    progress: createProgress(definition, commit, snapshot, targetIds, sourceKey, baselineSequence),
    ...(reduction.validation?.changes ? { validateStateChanges: true } : {}),
    ...(reduction.changeFeed !== undefined
      ? {
          additionalWrites: [
            {
              kind: 'projection_changes',
              collection: reduction.changeFeed,
              targets: finalDocuments.map(({ targetDocumentId, statePatch }) => ({
                targetDocumentId,
                transitions: statePatch.kind === 'ordered' ? statePatch.transitions : []
              }))
            }
          ]
        }
      : {})
  });
}

function allResolvedTargetsDeduplicated<TState>(
  definition: ProjectionCommitDefinitionInput<TState>,
  commit: ProjectionSourceCommit,
  reduction: ReductionState<TState>
): boolean {
  return (
    definition.deduplication.strategy === 'in_document' &&
    reduction.touched.size === 0 &&
    Array.prototype.some.call(commit.events, (event: ProjectionSourceEvent) => routeEvent(definition, event, reduction.links)?.targetIds.length)
  );
}

export function reduceProjectionSourceCommit<TState>(
  definition: ProjectionCommitDefinitionInput<TState>,
  generation: string,
  commit: ProjectionSourceCommit,
  snapshot: ProjectionSourceCommitSnapshot<TState>,
  baselineSequence?: number,
  projectionChanges?: string,
  validation?: ProjectionStateValidation,
  setRouting?: {
    memberships: Map<string, ProjectionJoinMembership>;
    events: readonly (SetRoutingEntry<TState> | null)[];
    seeds?: JoinSeedInputs;
    probeSiblings?: boolean;
  }
): ProjectionReductionResult<TState> {
  if (Boolean(definition.joinMembership) !== Boolean(setRouting)) {
    return { status: 'terminal', reason: 'Set-v1 reduction requires a validated membership snapshot.' };
  }
  if (Boolean(definition.joinInitializers?.length) !== Boolean(setRouting?.seeds)) {
    return { status: 'terminal', reason: 'Join initialization requires registered native seed inputs.' };
  }
  if (projectionChanges !== undefined && definition.deduplication.strategy !== 'none' && snapshot.changeReceipt && snapshot.changeReceipt !== 'missing') {
    return snapshot.changeReceipt === 'committed'
      ? { status: 'deduplicated' }
      : { status: 'terminal', reason: 'projection change source commit or collection identity mismatch' };
  }
  if (projectionChanges !== undefined && definition.deduplication.strategy !== 'none' && commit.commitSequence <= (baselineSequence ?? -1))
    return { status: 'deduplicated' };
  if (definition.deduplication.strategy === 'own_record' && snapshot.ownRecordSequence !== null && commit.commitSequence <= snapshot.ownRecordSequence) {
    return projectionChanges !== undefined ? { status: 'terminal', reason: MISSING_PROJECTION_CHANGES_HISTORY } : { status: 'deduplicated' };
  }
  const joinedCommitReadId = setRouting ? snapshot.joinedCommitReadId : undefined;
  if (setRouting && !isCanonicalProjectionUuid(joinedCommitReadId)) return { status: 'terminal', reason: 'Joined commit requires an original read identity.' };
  const sourceKey = projectionUuidToBase64Url22(commit.streamId);
  const reduction: ReductionState<TState> = {
    commit,
    documents: new Map(),
    touched: new Set(),
    links: linksByKey(snapshot.links),
    stagedLinks: new Map(),
    snapshotTargets: new Map(snapshot.targets.map((target) => [target.targetDocumentId, target])),
    membershipReads: new Set(),
    ...(joinedCommitReadId ? { joinedCommitReadId } : {}),
    ...(setRouting ? { memberships: new JoinMembershipStaging(setRouting.memberships), setEvents: setRouting.events } : {}),
    ...(setRouting?.seeds ? { seeds: setRouting.seeds } : {}),
    ...(setRouting?.probeSiblings ? { probeSiblings: true } : {}),
    missingTargets: new Set(),
    missingLinks: new Map(),
    ...(isNativeProjectionCaptureSnapshot(snapshot) ? { nativeSnapshot: snapshot } : {}),
    ...(validation ? { validation } : {}),
    ...(projectionChanges === undefined ? {} : { changeFeed: projectionChanges })
  };
  try {
    applyEvents(definition, commit, snapshot, reduction, sourceKey);
  } catch (error) {
    if (error instanceof NeedsJoinSeeds) return needsSnapshot(reduction) ?? { status: 'needs_join_seeds', inputs: error.inputs };
    if (error instanceof NeedsJoinSeedMemberships) {
      const missing = needsSnapshot(reduction);
      if (missing) return missing;
    }
    const reason = error instanceof Error ? error.message : 'projection handler threw';
    if (error instanceof ProjectionJoinCapacityError) return { status: 'membership_capacity', reason };
    return { status: 'terminal', reason, ...(error instanceof ProjectionJoinMembershipValidationError ? { invalidMembershipInput: true } : {}) };
  }
  if (reduction.previouslyAppliedTarget) return { status: 'terminal', reason: MISSING_PROJECTION_CHANGES_HISTORY };
  const missing = needsSnapshot(reduction);
  if (missing) return missing;
  try {
    if (allResolvedTargetsDeduplicated(definition, commit, reduction)) return { status: 'deduplicated' };
    return { status: 'planned', request: createRequest(definition, generation, commit, snapshot, reduction, sourceKey, baselineSequence) };
  } catch (error) {
    return { status: 'terminal', reason: error instanceof Error ? error.message : 'projection plan failed' };
  }
}
