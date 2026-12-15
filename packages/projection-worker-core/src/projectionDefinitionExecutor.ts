import type {
  CommitProjectionSourceCommitCommitted,
  CommitProjectionSourceCommitRequest,
  ProjectionChangesReceipt,
  ProjectionSourceCommit,
  ProjectionSourceCommitSnapshot,
  ProjectionSourceCommitStorePort
} from '@redemeine/projection-runtime-core';
import {
  isCanonicalProjectionUuid,
  JOIN_MEMBERSHIP_FENCE_CAPACITY,
  ProjectionJoinCapacityError,
  ProjectionJoinMembershipResultCapacityError,
  ProjectionJoinMembershipValidationError,
  matchProjectionChangesReceipt,
  ownProjectionState,
  projectionChangesIdentity
} from '@redemeine/projection-runtime-core';
import type { ProjectionDefinitionCommitOutcome } from './commitCoordinatorContracts';
import type { ProjectionCommitDefinitionInput } from './commitRegistrationContracts';
import type { JoinSeedInput } from './joinSeedReduction';
import type { JoinSeedReader } from './joinSeedReaders';
import { JoinSeedTurn, MAX_JOIN_SEED_READS } from './joinSeedTurn';
import { fencesReadSet, resumeSeedRead } from './projectionDefinitionSeedInputs';
import { linksByKey, planSetRouting, preplanSetRouting, routeEvent, routingLinkRequests, type SetRoutingEntry } from './projectionCommitRouting';
import { reduceProjectionSourceCommit, type ProjectionReductionResult, type ProjectionStateValidation } from './projectionCommitReducer';
import { observeProjectionLanes, runProjectionTargetLanes, trackProjectionMembershipWrite, type ProjectionLaneScheduler } from './targetLaneScheduler';
import type { ProjectionLaneReadObservation } from './projectionLaneReadActivity';
import { collectSetTargets, observedMemberships } from './joinMembershipReduction';
import { checkLinkBudget, ExtraDiscoveryTime, ProjectionSnapshotDiscovery } from './projectionSnapshotDiscovery';
import {
  capacityRejection,
  checkDeferredReceipt,
  failed,
  hasNativeSnapshots,
  initialReadFailure,
  loadFailure,
  loadInitialSnapshot,
  loadSnapshot,
  recordsReliableReceipt,
  replayOutcome,
  resolveMembershipReadFailure,
  validateDefinitionTurn,
  type CapacityResult
} from './projectionDefinitionSnapshot';

type SetPlan<T> = readonly (SetRoutingEntry<T> | null)[];
type DiscoveredSnapshot<T> = { snapshot: ProjectionSourceCommitSnapshot<T>; stamp: ProjectionLaneReadObservation };
export interface ProjectionDefinitionExecutorOptions<TState> {
  definition: ProjectionCommitDefinitionInput<TState>;
  generation: string;
  projectionChanges?: string;
  stateValidation?: ProjectionStateValidation;
  store: ProjectionSourceCommitStorePort<TState>;
  lanes: ProjectionLaneScheduler;
  maxConflictRetries: number;
  stableSingleTarget?: boolean;
  baselineSequence?: number;
  alreadyCovered?: boolean;
  joinSeedReaders?: readonly JoinSeedReader[];
}

function provisionalTargets<TState>(
  definition: ProjectionCommitDefinitionInput<TState>,
  commit: ProjectionSourceCommit,
  snapshot: ProjectionSourceCommitSnapshot<TState>
): readonly string[] {
  const links = linksByKey(snapshot.links);
  const targets = new Set<string>();
  for (let index = 0; index < commit.events.length; index++) {
    const event = commit.events[index]!;
    for (const targetId of routeEvent(definition, event, links)?.targetIds ?? []) targets.add(targetId);
  }
  return [...targets].sort();
}

function setMemberships<TState>(snapshot: ProjectionSourceCommitSnapshot<TState>, links: readonly { aggregateType: string; aggregateId: string }[]) {
  if (snapshot.links.length) throw new Error('Mixed scalar and set membership snapshot.');
  return observedMemberships(snapshot.joinMemberships, links);
}

type AttemptResult<TState> =
  | CapacityResult
  | { kind: 'expand'; reduction: Extract<ProjectionReductionResult<TState>, { status: 'needs_snapshot' }> }
  | { kind: 'retarget'; targets: Set<string> }
  | { kind: 'read_seeds'; inputs: readonly JoinSeedInput[]; readSet?: ProjectionSourceCommitSnapshot<TState> }
  | { kind: 'refresh_read_set' }
  | { kind: 'retry_without_siblings' }
  | { kind: 'conflict'; reason: string };

function matchesReceiptTargets(receipt: ProjectionChangesReceipt, request: CommitProjectionSourceCommitRequest): boolean {
  const documents = request.finalDocuments;
  if (receipt.kind === 'projection_changes_empty') return documents.length === 0;
  if (receipt.targets.length !== documents.length) return false;
  const expected = new Set(documents.map(({ targetDocumentId }) => targetDocumentId));
  return receipt.targets.every(({ targetDocumentId }) => expected.has(targetDocumentId));
}

function hasMatchingCommitReceipt(request: CommitProjectionSourceCommitRequest, result: CommitProjectionSourceCommitCommitted): boolean {
  const identity = projectionChangesIdentity(request);
  if (!identity) return true;
  const writes = result.additionalWrites;
  const empty = result.emptyChangeReceipt;
  if (writes !== undefined && (empty !== undefined || !Array.isArray(writes) || writes.length !== 1 || writes[0]?.kind !== 'projection_changes')) return false;
  if (empty !== undefined && empty?.kind !== 'projection_changes_empty') return false;
  const receipt = writes?.[0] ?? empty;
  if (!receipt) return false;
  const reliable = request.progress.strategy !== 'none';
  const applicationId = reliable ? undefined : receipt.applicationId;
  if (!reliable && !isCanonicalProjectionUuid(applicationId)) return false;
  // A canonical replay can describe an earlier plan, not the losing attempt's target set.
  return (
    matchProjectionChangesReceipt(identity, receipt, applicationId) === 'committed' && (result.replayed === true || matchesReceiptTargets(receipt, request))
  );
}

async function commitReduction<TState>(
  options: ProjectionDefinitionExecutorOptions<TState>,
  commit: ProjectionSourceCommit,
  reduction: Extract<ProjectionReductionResult<TState>, { status: 'planned' }>,
  attempt: number,
  snapshot?: ProjectionSourceCommitSnapshot<TState>
): Promise<AttemptResult<TState>> {
  try {
    const request = reduction.request;
    const result = await trackProjectionMembershipWrite(
      options.lanes,
      { name: request.projectionName, generation: request.projectionGeneration },
      request.joinMembershipFences,
      () => (snapshot ? options.store.commitProjectionSourceCommit(request, snapshot) : options.store.commitProjectionSourceCommit(request))
    );
    if (result.status === 'committed') {
      if (
        (result.replayed !== undefined && typeof result.replayed !== 'boolean') ||
        (result.replayed === true && reduction.request.progress.strategy === 'none')
      ) {
        return { kind: 'done', outcome: failed('terminal', 'Store returned an invalid commit replay flag.', attempt) };
      }
      if (!hasMatchingCommitReceipt(reduction.request, result)) {
        return { kind: 'done', outcome: failed('terminal', 'Store did not return a matching projection_changes receipt.', attempt) };
      }
      const outcome =
        result.commitSequence === commit.commitSequence
          ? { status: result.replayed === true ? ('deduplicated' as const) : ('committed' as const), attempts: attempt }
          : failed('terminal', 'Store returned a mismatched commit sequence.', attempt);
      return { kind: 'done', outcome };
    }
    if (!result.retryable) return { kind: 'done', outcome: failed('terminal', result.reason, attempt) };
    return result.category === 'conflict'
      ? { kind: 'conflict', reason: result.reason }
      : { kind: 'done', outcome: failed(result.category, result.reason, attempt) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'commit outcome unknown';
    return { kind: 'done', outcome: failed('ambiguous', reason, attempt) };
  }
}

async function executeAttempt<TState>(
  options: ProjectionDefinitionExecutorOptions<TState>,
  commit: ProjectionSourceCommit,
  targets: ReadonlySet<string>,
  discovery: ProjectionSnapshotDiscovery,
  attempt: number,
  setPlan: SetPlan<TState> | undefined,
  confirmCapacity: boolean,
  expandedLinks: boolean,
  seeds?: JoinSeedTurn,
  readSet?: ProjectionSourceCommitSnapshot<TState>,
  discovered?: DiscoveredSnapshot<TState>
): Promise<AttemptResult<TState>> {
  const { links } = discovery;
  const ids = [...targets];
  // Discovery cannot wait for lanes inside Mongo's retry callback. Discard its optimistic view if
  // lane traffic during discovery could have put an earlier local write ahead of this turn.
  const reusable = discovered?.stamp.canReuse(ids) ? discovered.snapshot : undefined;
  return runProjectionTargetLanes(options.lanes, { name: options.definition.name, generation: options.generation }, ids, async () => {
    const native = hasNativeSnapshots(options) && !confirmCapacity;
    let snapshot: ProjectionSourceCommitSnapshot<TState>;
    try {
      snapshot = readSet ?? reusable ?? (await loadSnapshot(options, commit, [...ids].sort(), links, native ? 'turn' : 'legacy'));
    } catch (error) {
      if (discovery.hasSiblingLinks) return { kind: 'retry_without_siblings' };
      if (error instanceof ProjectionJoinCapacityError)
        return capacityRejection(
          options,
          commit,
          error.message,
          attempt,
          confirmCapacity,
          expandedLinks && error instanceof ProjectionJoinMembershipResultCapacityError
        );
      if (error instanceof ProjectionJoinMembershipValidationError) {
        return { kind: 'done', outcome: await resolveMembershipReadFailure(options, commit, error, attempt) };
      }
      return { kind: 'done', outcome: (await checkDeferredReceipt(options, commit, attempt)) ?? loadFailure(error, attempt) };
    }
    if (confirmCapacity && recordsReliableReceipt(options) && snapshot.changeReceipt === undefined) {
      return { kind: 'done', outcome: failed('ambiguous', 'Store did not verify the projection_changes receipt.', attempt) };
    }
    const replay = replayOutcome(options, commit, snapshot, attempt, native);
    if (replay?.status === 'deduplicated' && seeds?.hasFailures && !recordsReliableReceipt(options)) {
      return { kind: 'done', outcome: failed('ambiguous', 'Own progress alone cannot verify a prior turn after a join seed failure.', attempt) };
    }
    if (replay) return { kind: 'done', outcome: replay };
    if (setPlan && snapshot.joinedCommitEvidenceCapability !== 'read-bound-original-v2')
      return {
        kind: 'done',
        outcome:
          (await checkDeferredReceipt(options, commit, attempt)) ?? failed('terminal', 'Store does not support required joined commit evidence.', attempt)
      };
    return reduceAttempt(options, commit, snapshot, targets, links, {
      attempt,
      setPlan,
      confirmCapacity,
      native,
      expandedLinks,
      ...(seeds ? { seeds } : {}),
      reused: readSet !== undefined,
      discovery
    });
  });
}

async function reduceAttempt<TState>(
  options: ProjectionDefinitionExecutorOptions<TState>,
  commit: ProjectionSourceCommit,
  snapshot: ProjectionSourceCommitSnapshot<TState>,
  targets: ReadonlySet<string>,
  links: ReturnType<typeof routingLinkRequests>,
  settings: {
    attempt: number;
    setPlan: SetPlan<TState> | undefined;
    confirmCapacity: boolean;
    native: boolean;
    expandedLinks: boolean;
    seeds?: JoinSeedTurn;
    reused: boolean;
    discovery: ProjectionSnapshotDiscovery;
  }
): Promise<AttemptResult<TState>> {
  const { attempt, setPlan, confirmCapacity, native, expandedLinks, seeds, reused, discovery } = settings;
  let reduction: ProjectionReductionResult<TState>;
  try {
    const memberships = setPlan ? setMemberships(snapshot, links) : undefined;
    if (setPlan && memberships) {
      const currentTargets = collectSetTargets(setPlan, memberships);
      if ([...currentTargets].some((id) => !targets.has(id))) return { kind: 'retarget', targets: currentTargets };
    }
    reduction = reduceProjectionSourceCommit(
      options.definition,
      options.generation,
      commit,
      snapshot,
      options.baselineSequence,
      options.projectionChanges,
      options.stateValidation,
      setPlan && memberships
        ? {
            events: setPlan,
            memberships,
            ...(seeds ? { seeds, probeSiblings: discovery.enabled } : {})
          }
        : undefined
    );
  } catch (error) {
    if (discovery.hasSiblingLinks) return { kind: 'retry_without_siblings' };
    if (error instanceof ProjectionJoinMembershipResultCapacityError) {
      return capacityRejection(options, commit, error.message, attempt, confirmCapacity, expandedLinks);
    }
    if (reused) return { kind: 'refresh_read_set' };
    if (error instanceof ProjectionJoinCapacityError) return capacityRejection(options, commit, error.message, attempt, confirmCapacity);
    if (error instanceof ProjectionJoinMembershipValidationError) {
      return { kind: 'done', outcome: await resolveMembershipReadFailure(options, commit, error, attempt) };
    }
    return { kind: 'done', outcome: failed('terminal', error instanceof Error ? error.message : 'Invalid membership snapshot.', attempt) };
  }
  if (reduction.status === 'needs_snapshot') return { kind: 'expand', reduction };
  if (reduction.status === 'needs_join_seeds')
    return {
      kind: 'read_seeds',
      inputs: reduction.inputs,
      ...(native && snapshot.joinSeedReadSet === 'revision-cas-v1' && ownProjectionState(snapshot) ? { readSet: snapshot } : {})
    };
  if (reused && (reduction.status !== 'planned' || !fencesReadSet(snapshot, reduction.request))) return { kind: 'refresh_read_set' };
  if (reduction.status === 'membership_capacity') return capacityRejection(options, commit, reduction.reason, attempt, confirmCapacity);
  if (reduction.status === 'terminal') {
    const receipt =
      !reduction.invalidMembershipInput && snapshot.changeReceipt === undefined ? await checkDeferredReceipt(options, commit, attempt) : undefined;
    return { kind: 'done', outcome: receipt ?? failed('terminal', reduction.reason, attempt) };
  }
  if (reduction.status === 'deduplicated') {
    return { kind: 'done', outcome: { status: 'deduplicated', attempts: attempt } };
  }
  if (reduction.request.absentCandidateDocumentIds && snapshot.joinCandidateAbsenceCapability !== 'atomic-absence-v1') {
    return {
      kind: 'done',
      outcome: (await checkDeferredReceipt(options, commit, attempt)) ?? failed('terminal', 'Store cannot fence joined candidate document absences.', attempt)
    };
  }
  if (options.stableSingleTarget && (reduction.request.finalDocuments.length > 1 || reduction.request.stagedLinks.length > 0)) {
    return {
      kind: 'done',
      outcome:
        (await checkDeferredReceipt(options, commit, attempt)) ?? failed('terminal', 'Legacy in-document cutover forbids fanout or link mutation.', attempt)
    };
  }
  const result = await commitReduction(options, commit, reduction, attempt, native || setPlan ? snapshot : undefined);
  if (setPlan && result.kind === 'done' && result.outcome.status === 'terminal' && result.outcome.reason === JOIN_MEMBERSHIP_FENCE_CAPACITY) {
    return capacityRejection(options, commit, result.outcome.reason, attempt, confirmCapacity, reused);
  }
  return result;
}

export async function executeProjectionDefinition<TState>(
  options: ProjectionDefinitionExecutorOptions<TState>,
  commit: ProjectionSourceCommit
): Promise<ProjectionDefinitionCommitOutcome> {
  const invalid = validateDefinitionTurn(options, commit);
  if (invalid) return invalid;
  const seeds = options.joinSeedReaders?.length ? new JoinSeedTurn(options.joinSeedReaders, performance.now()) : undefined;
  const setMode = options.definition.joinMembership === 'set-v1';
  const links = routingLinkRequests(options.definition, commit.events);
  const native = hasNativeSnapshots(options);
  const lookupEarly = recordsReliableReceipt(options) && (options.alreadyCovered || commit.commitSequence <= (options.baselineSequence ?? -1));
  const deriveTargets =
    native &&
    setMode &&
    links.length > 0 &&
    !lookupEarly &&
    !options.alreadyCovered &&
    options.store.joinedSourceCommitSnapshotCapability === 'membership-targets-v1';
  try {
    if (setMode) checkLinkBudget(links, { name: options.definition.name, generation: options.generation });
  } catch (error) {
    return failed('terminal', (error as Error).message, 0);
  }
  const preplanned = deriveTargets ? preplanSetRouting(options.definition, commit.events) : undefined;
  const settings = { native, lookupEarly, setMode, preplanned };
  const stamp =
    preplanned && 'plan' in preplanned
      ? observeProjectionLanes(options.lanes, { name: options.definition.name, generation: options.generation }, links)
      : undefined;
  try {
    const prepared = await prepareDefinitionTurn(options, commit, links, settings);
    if ('status' in prepared) return prepared;
    // The first attempt checks the stamp and reserves its lanes synchronously.
    const { targets, setPlan, confirmCapacity, initial } = prepared;
    return executeWithRetries(options, commit, targets, links, setPlan, confirmCapacity, seeds, stamp && initial ? { stamp, snapshot: initial } : undefined);
  } finally {
    stamp?.close();
  }
}

async function prepareDefinitionTurn<TState>(
  options: ProjectionDefinitionExecutorOptions<TState>,
  commit: ProjectionSourceCommit,
  links: ReturnType<typeof routingLinkRequests>,
  settings: Parameters<typeof loadInitialSnapshot<TState>>[3]
) {
  const { native, lookupEarly, setMode, preplanned } = settings;
  let initial: ProjectionSourceCommitSnapshot<TState> | undefined;
  let confirmCapacity = false;
  try {
    initial = await loadInitialSnapshot(options, commit, links, settings);
  } catch (error) {
    const result = await initialReadFailure(options, commit, error, preplanned !== undefined && 'plan' in preplanned);
    if (result.kind === 'done') return result.outcome;
    confirmCapacity = true;
  }
  const replay = initial && replayOutcome(options, commit, initial, 0, native && !lookupEarly);
  if (replay) return replay;
  let setPlan: SetPlan<TState> | undefined;
  let targets = new Set<string>();
  try {
    if (preplanned && 'error' in preplanned) throw preplanned.error;
    setPlan = preplanned?.plan ?? (setMode ? planSetRouting(options.definition, commit.events) : undefined);
    if (initial)
      targets = setPlan ? collectSetTargets(setPlan, setMemberships(initial, links)) : new Set(provisionalTargets(options.definition, commit, initial));
  } catch (error) {
    if (setPlan && error instanceof ProjectionJoinCapacityError) {
      const result = await capacityRejection(options, commit, error.message, 0, false);
      if (result.kind === 'done') return result.outcome;
      confirmCapacity = true;
    } else {
      if (error instanceof ProjectionJoinMembershipValidationError) return resolveMembershipReadFailure(options, commit, error, 0);
      return (await checkDeferredReceipt(options, commit, 0)) ?? failed('terminal', error instanceof Error ? error.message : 'projection routing failed', 0);
    }
  }
  return { targets, setPlan, confirmCapacity, initial };
}

async function executeWithRetries<TState>(
  options: ProjectionDefinitionExecutorOptions<TState>,
  commit: ProjectionSourceCommit,
  targets: Set<string>,
  initialLinks: ReturnType<typeof routingLinkRequests>,
  setPlan: SetPlan<TState> | undefined,
  confirmCapacity: boolean,
  seeds?: JoinSeedTurn,
  discovered?: DiscoveredSnapshot<TState>
): Promise<ProjectionDefinitionCommitOutcome> {
  const discovery = new ProjectionSnapshotDiscovery(
    initialLinks,
    { name: options.definition.name, generation: options.generation },
    Boolean(setPlan),
    Boolean(seeds)
  );
  const expansionBudget = commit.events.length * 2 + 2;
  let allowance = options.maxConflictRetries + expansionBudget + (seeds ? MAX_JOIN_SEED_READS + 1 : 0);
  const extraDiscovery = new ExtraDiscoveryTime();
  let conflicts = 0,
    attempt = 0,
    ordinaryPasses = 0;
  let readSet: ProjectionSourceCommitSnapshot<TState> | undefined;
  let reuse = true;
  while (ordinaryPasses < allowance) {
    attempt += 1;
    ordinaryPasses += 1;
    const startedAt = setPlan && attempt >= allowance ? performance.now() : undefined;
    const reused = readSet !== undefined;
    let outcome = await executeAttempt(
      options,
      commit,
      targets,
      discovery,
      attempt,
      setPlan,
      confirmCapacity,
      discovery.links.length > initialLinks.length,
      seeds,
      readSet,
      attempt === 1 && !confirmCapacity ? discovered : undefined
    );
    readSet = undefined;
    if (outcome.kind === 'retry_without_siblings') {
      // Speculative lookups must not take precedence over an earlier real callback or failure.
      discovery.withoutSiblings();
      allowance += 1;
      continue;
    }
    if (outcome.kind === 'read_seeds') {
      const loaded = seeds!.loaded.size;
      const decision = await resumeSeedRead(options, commit, seeds!, outcome.inputs, attempt, reused);
      // Each newly acquired input can expose another membership discovery, independently of OCC.
      allowance += seeds!.loaded.size - loaded;
      if (!decision) {
        if (reuse) readSet = outcome.readSet;
        continue;
      }
      if (decision.kind === 'retry_seed_inputs') continue;
      outcome = decision;
    }
    if (outcome.kind === 'retarget') {
      targets = outcome.targets;
      continue;
    }
    if (outcome.kind === 'expand') {
      try {
        if (discovery.expand(outcome.reduction.links, outcome.reduction.siblingLinks)) {
          // Each epoch grows only up to the validated key/byte cap. Optional probes earn nothing.
          if (!extraDiscovery.charge(startedAt)) return failed('transient', 'Additional membership discovery time exhausted.', attempt);
          ordinaryPasses -= 1;
        }
        for (const target of outcome.reduction.targetIds) targets.add(target);
        continue;
      } catch (error) {
        if (!(error instanceof ProjectionJoinCapacityError)) return loadFailure(error, attempt);
        // Old discovery keys can overflow only in combination with their replacements.
        outcome = await capacityRejection(options, commit, error.message, attempt, confirmCapacity, true);
      }
    }
    if (outcome.kind === 'done') return outcome.outcome;
    if (outcome.kind === 'refresh_read_set') {
      reuse = false;
      continue;
    }
    if (outcome.kind === 'confirm_capacity') {
      confirmCapacity = true;
      reuse = false;
      allowance += expansionBudget;
      targets.clear();
      discovery.reset();
      continue;
    }
    conflicts += 1;
    if (conflicts > options.maxConflictRetries) return failed('conflict', outcome.reason, attempt);
    if (setPlan) {
      // Only the original event keys and candidates survive a discarded OCC plan.
      discovery.reset();
      targets.clear();
      confirmCapacity = false;
      allowance += expansionBudget;
    }
  }
  return failed('transient', 'Projection replan budget exhausted without sufficient membership progress.', attempt);
}
