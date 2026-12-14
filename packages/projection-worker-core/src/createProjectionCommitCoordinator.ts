import type { JoinStreamDefinition } from '@redemeine/projection';
import { snapshotCallbacks } from './snapshotCallbacks';
import {
  isCompleteCommitRangeCapability,
  createProjectionDispatchBindingProof,
  matchesProjectionDispatchBinding,
  ownProjectionJson,
  ProjectionDispatchBindingMismatchError,
  type ProjectionSourceCommitValidationResult,
  validateCompleteCommitRange,
  validateProjectionQueueRegistryManifest,
  validateProjectionSourceCommit
} from '@redemeine/projection-runtime-core';
import type { ProjectionDispatchBindingProof, ProjectionSourceCommit, ProjectionSourceCommitStorePort } from '@redemeine/projection-runtime-core';
import type {
  ProjectionCommitCoordinator,
  ProjectionCommitCoordinatorInput,
  ProjectionCommitCoordinatorOutcome,
  ProjectionCommitDefinitionInput,
  ProjectionCommitRegistryInput,
  ProjectionDefinitionCommitResult
} from './commitCoordinatorContracts';
import { executeProjectionDefinition } from './projectionDefinitionExecutor';
import { createProjectionLaneScheduler, type ProjectionLaneScheduler } from './targetLaneScheduler';
import { resolveCoordinatorStores } from './commitCoordinatorStores';

const DEFAULT_MAX_GAP_PAGES = 1_000;
const DEFAULT_MAX_CONFLICT_RETRIES = 3;

function assertOptions<TState>(options: ProjectionCommitCoordinatorInput<TState>): void {
  const manifestIssues = validateProjectionQueueRegistryManifest(options.manifest);
  if (manifestIssues.length > 0) throw new Error(`Invalid registry manifest: ${manifestIssues.join(',')}`);
  if (!isCompleteCommitRangeCapability(options.rangeReader.capability)) throw new Error('Complete unsliced commit range capability is required.');
  if (!Number.isSafeInteger(options.maxCommits) || options.maxCommits <= 0) throw new Error('maxCommits must be a positive safe integer.');
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0) throw new Error('maxBytes must be a positive safe integer.');
  if (options.maxGapPages !== undefined && (!Number.isSafeInteger(options.maxGapPages) || options.maxGapPages <= 0)) {
    throw new Error('maxGapPages must be a positive safe integer.');
  }
  if (options.maxConflictRetries !== undefined && (!Number.isSafeInteger(options.maxConflictRetries) || options.maxConflictRetries < 0)) {
    throw new Error('maxConflictRetries must be a nonnegative safe integer.');
  }
  if (options.manifest.queueId !== options.queueBindingId) throw new Error('Registry manifest queue does not match queue binding.');
  if (options.manifest.definitions.length !== options.definitions.length) throw new Error('Runtime registry must exactly match the immutable manifest.');
  for (const [index, entry] of options.definitions.entries()) {
    if (!entry.definition.deduplication) {
      throw new Error(`Projection '${entry.definition.name}' requires an explicit deduplication strategy.`);
    }
    const manifest = options.manifest.definitions[index];
    if (!manifest || manifest.projectionName !== entry.definition.name || manifest.generation !== entry.generation) {
      throw new Error('Runtime registry order and scopes must exactly match the immutable manifest.');
    }
    if (manifest.projectionChanges !== entry.projectionChanges) {
      throw new Error('Projection change configuration must match the immutable manifest for its generation.');
    }
    const joined = (entry.definition.joinStreams?.length ?? 0) > 0 || (entry.definition.reverseSubscribeStreams?.length ?? 0) > 0;
    if (joined !== (manifest.joined === true)) throw new Error('Joined definition must be declared in the immutable manifest.');
    if (entry.definition.joinMembership !== manifest.joinMembership) {
      throw new Error('Join membership format must match the immutable manifest.');
    }
    const { fromStream, joinStreams = [], reverseSubscribeStreams = [], joinMembership } = entry.definition;
    if (joinMembership !== 'set-v1' && [fromStream, ...joinStreams, ...reverseSubscribeStreams].some((stream) => 'candidateSelectors' in stream)) {
      throw new Error('Candidate selectors require joinMembership: set-v1.');
    }
  }
}

function failureOutcome(
  reason: string,
  processedSequences: readonly number[],
  definitions: readonly ProjectionDefinitionCommitResult[],
  terminal = false
): ProjectionCommitCoordinatorOutcome {
  return { status: terminal ? 'terminal' : 'retryable', reason, processedSequences, definitions };
}

function freezeDefinition<TState>(definition: ProjectionCommitDefinitionInput<TState>): ProjectionCommitDefinitionInput<TState> {
  const copyStream = ({ aggregate, handlers, candidateSelectors }: JoinStreamDefinition<TState>) =>
    Object.freeze({
      aggregate: Object.freeze({ ...aggregate }),
      handlers: snapshotCallbacks(handlers),
      ...(candidateSelectors ? { candidateSelectors: snapshotCallbacks(candidateSelectors) } : {})
    });
  const joinStreams = (definition.joinStreams ?? []).map(copyStream);
  const reverseSubscribeStreams = (definition.reverseSubscribeStreams ?? []).map(copyStream);
  const subscriptions = [...definition.subscriptions];
  Object.freeze(joinStreams);
  Object.freeze(reverseSubscribeStreams);
  Object.freeze(subscriptions);
  const deduplication = {
    ...definition.deduplication,
    ...('warnings' in definition.deduplication && definition.deduplication.warnings
      ? { warnings: Object.freeze({ ...definition.deduplication.warnings }) }
      : {})
  };
  const copy: ProjectionCommitDefinitionInput<TState> = {
    ...definition,
    fromStream: copyStream(definition.fromStream),
    joinStreams,
    reverseSubscribeStreams,
    subscriptions,
    deduplication: Object.freeze(deduplication),
    ...(definition.joinInitializers ? { joinInitializers: Object.freeze(definition.joinInitializers.map((value) => Object.freeze({ ...value }))) } : {}),
    ...(definition.hooks ? { hooks: Object.freeze({ ...definition.hooks }) } : {})
  };
  return Object.freeze(copy);
}

interface CoordinatorRuntime<TState> {
  options: ProjectionCommitCoordinatorInput<TState>;
  definitions: readonly (ProjectionCommitRegistryInput<TState> & { readonly store: ProjectionSourceCommitStorePort<TState> })[];
  dispatchProof: ProjectionDispatchBindingProof;
  sourceStartAnchors: Readonly<Record<string, number>>;
  sourceLanes: ProjectionLaneScheduler;
  targetLanes: ProjectionLaneScheduler;
  maxGapPages: number;
  maxConflictRetries: number;
  ownsSourceData: boolean;
}

type GapResult = { status: 'recovered'; commits: readonly ProjectionSourceCommit[] } | { status: 'failed'; outcome: ProjectionCommitCoordinatorOutcome };

interface DispatchScope {
  startAnchor: number;
  strategyScope?: readonly { stableSingleTarget: boolean }[] | undefined;
  alreadyCovered?: boolean;
  verifyCoveredPoll?: boolean;
}

async function dispatch<TState>(
  runtime: CoordinatorRuntime<TState>,
  commit: ProjectionSourceCommit,
  scope: DispatchScope
): Promise<{
  outcome: ProjectionCommitCoordinatorOutcome;
  complete: boolean;
}> {
  const results: ProjectionDefinitionCommitResult[] = [];
  for (const [index, entry] of runtime.definitions.entries()) {
    if (scope.verifyCoveredPoll && (entry.projectionChanges === undefined || entry.definition.deduplication.strategy === 'none')) continue;
    if (commit.commitSequence < scope.startAnchor && entry.definition.deduplication.strategy !== 'none') {
      results.push({ projectionName: entry.definition.name, projectionGeneration: entry.generation, outcome: { status: 'deduplicated', attempts: 0 } });
      continue;
    }
    const outcome = await executeProjectionDefinition(
      {
        definition: entry.definition,
        generation: entry.generation,
        store: entry.store,
        lanes: runtime.targetLanes,
        maxConflictRetries: runtime.maxConflictRetries,
        stableSingleTarget: scope.strategyScope?.[index]?.stableSingleTarget === true && entry.definition.deduplication.strategy === 'in_document',
        alreadyCovered: scope.alreadyCovered === true,
        ...(entry.projectionChanges !== undefined ? { projectionChanges: entry.projectionChanges } : {}),
        ...(entry.joinSeedReaders ? { joinSeedReaders: entry.joinSeedReaders } : {}),
        ...(runtime.options.stateValidation ? { stateValidation: runtime.options.stateValidation } : {}),
        ...(scope.strategyScope ? { baselineSequence: scope.startAnchor - 1 } : {})
      },
      commit
    );
    results.push({ projectionName: entry.definition.name, projectionGeneration: entry.generation, outcome });
    if (outcome.status === 'committed' || outcome.status === 'deduplicated') continue;
    const reason = 'reason' in outcome ? outcome.reason : 'Definition did not complete.';
    return { complete: false, outcome: failureOutcome(reason, [], results, outcome.status === 'terminal') };
  }
  return { complete: true, outcome: { status: 'completed', processedSequences: [], definitions: results } };
}

async function readGap<TState>(runtime: CoordinatorRuntime<TState>, commit: ProjectionSourceCommit, initialAfter: number | null): Promise<GapResult> {
  const recovered: ProjectionSourceCommit[] = [];
  let after = initialAfter;
  for (let page = 0; page < runtime.maxGapPages && (after ?? -1) < commit.commitSequence - 1; page += 1) {
    const request = {
      sourceId: commit.streamId,
      afterSequence: after,
      throughSequence: commit.commitSequence - 1,
      maxCommits: runtime.options.maxCommits,
      maxBytes: runtime.options.maxBytes
    };
    let range;
    try {
      range = await runtime.options.rangeReader.readCompleteRange(request);
      if (runtime.ownsSourceData && !ownProjectionJson(range)) {
        return { status: 'failed', outcome: failureOutcome('Complete commit gap must contain plain JSON data.', [], []) };
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Complete commit gap unavailable.';
      return { status: 'failed', outcome: failureOutcome(reason, [], []) };
    }
    const validation = validateCompleteCommitRange(request, range);
    if (!validation.valid || range.status !== 'complete') {
      const reason = `Complete commit gap unavailable: ${validation.issues.join(',')}`;
      return { status: 'failed', outcome: failureOutcome(reason, [], []) };
    }
    for (let index = 0; index < range.commits.length; index++) recovered.push(range.commits[index]!.commit);
    after = range.continuationAfterSequence;
  }
  if ((after ?? -1) < commit.commitSequence - 1) {
    return { status: 'failed', outcome: failureOutcome('Complete commit gap exceeded bounded page limit.', [], []) };
  }
  return { status: 'recovered', commits: recovered };
}

async function advanceCoverage<TState>(
  runtime: CoordinatorRuntime<TState>,
  sourceCommit: ProjectionSourceCommit,
  candidate: ProjectionSourceCommit,
  expectedSequence: number | null,
  processed: readonly number[],
  results: readonly ProjectionDefinitionCommitResult[]
): Promise<number | ProjectionCommitCoordinatorOutcome> {
  try {
    const advanced = await runtime.options.sourceOrder.advanceCoverage({
      queueBindingId: runtime.options.queueBindingId,
      sourceId: sourceCommit.streamId,
      expectedSequence,
      sequence: candidate.commitSequence
    });
    if (
      advanced.queueBindingId !== runtime.options.queueBindingId ||
      advanced.sourceId !== sourceCommit.streamId ||
      advanced.sequence !== candidate.commitSequence
    ) {
      return failureOutcome('Source order port returned mismatched advanced coverage.', processed, results, true);
    }
    return advanced.sequence;
  } catch (error) {
    return failureOutcome(error instanceof Error ? error.message : 'Coverage outcome unknown.', processed, results);
  }
}

async function processCandidates<TState>(
  runtime: CoordinatorRuntime<TState>,
  sourceCommit: ProjectionSourceCommit,
  candidates: readonly ProjectionSourceCommit[],
  initialCoverage: number | null,
  startAnchor = 0,
  strategyScope?: readonly { stableSingleTarget: boolean }[]
): Promise<ProjectionCommitCoordinatorOutcome> {
  const processed: number[] = [];
  const allResults: ProjectionDefinitionCommitResult[] = [];
  let expectedCoverage = initialCoverage;
  for (const candidate of candidates) {
    const dispatched = await dispatch(runtime, candidate, {
      startAnchor,
      strategyScope,
      alreadyCovered: candidate.commitSequence <= (expectedCoverage ?? -1)
    });
    allResults.push(...dispatched.outcome.definitions);
    if (!dispatched.complete) return { ...dispatched.outcome, processedSequences: processed, definitions: allResults };
    processed.push(candidate.commitSequence);
    if (candidate.commitSequence <= (expectedCoverage ?? -1)) continue;
    const advanced = await advanceCoverage(runtime, sourceCommit, candidate, expectedCoverage, processed, allResults);
    if (typeof advanced !== 'number') return advanced;
    expectedCoverage = advanced;
  }
  return { status: 'completed', processedSequences: processed, definitions: allResults };
}

async function processInSourceLane<TState>(
  runtime: CoordinatorRuntime<TState>,
  commit: ProjectionSourceCommit,
  pollOnly = false
): Promise<ProjectionCommitCoordinatorOutcome> {
  let admission;
  try {
    admission = await runtime.options.sourceOrder.admitForDispatch(commit, runtime.dispatchProof.manifest.queueId, runtime.dispatchProof);
  } catch (error) {
    return failureOutcome(
      error instanceof Error ? error.message : 'Source admission unavailable.',
      [],
      [],
      error instanceof ProjectionDispatchBindingMismatchError
    );
  }
  if (!matchesProjectionDispatchBinding(runtime.dispatchProof, admission.boundDispatchProof)) {
    return failureOutcome(new ProjectionDispatchBindingMismatchError().message, [], [], true);
  }
  if (admission.coverage.sourceId !== commit.streamId || admission.coverage.queueBindingId !== runtime.options.queueBindingId) {
    return failureOutcome('Source order port returned mismatched coverage.', [], [], true);
  }
  const coverage = admission.coverage.sequence;
  const startAnchor = admission.startAnchor;
  if (
    admission.strategyScope.length !== runtime.definitions.length ||
    admission.strategyScope.some((scope, index) => {
      const entry = runtime.definitions[index];
      return (
        !entry ||
        scope.projectionName !== entry.definition.name ||
        scope.generation !== entry.generation ||
        scope.strategy !== entry.definition.deduplication.strategy ||
        (scope.strategy === 'in_document' &&
          (!scope.stableSingleTarget ||
            !!entry.definition.joinStreams?.length ||
            !!entry.definition.reverseSubscribeStreams?.length ||
            !!entry.definition.subscriptions.length))
      );
    })
  )
    return failureOutcome('Cutover strategy scope or direct-routing eligibility mismatch.', [], [], true);
  if (
    !Number.isSafeInteger(startAnchor) ||
    startAnchor < 0 ||
    (runtime.sourceStartAnchors[commit.streamId] !== undefined && runtime.sourceStartAnchors[commit.streamId] !== startAnchor)
  ) {
    return failureOutcome('Missing or mismatched immutable source start anchor.', [], [], true);
  }
  if (commit.commitSequence < startAnchor) {
    const dispatched = await dispatch(runtime, commit, { startAnchor, strategyScope: admission.strategyScope });
    return dispatched.complete ? { status: 'completed', processedSequences: [], definitions: dispatched.outcome.definitions } : dispatched.outcome;
  }
  const after = coverage ?? (startAnchor === 0 ? null : startAnchor - 1);
  if (pollOnly && commit.commitSequence <= (after ?? -1)) {
    const checked = await dispatch(runtime, commit, {
      startAnchor,
      strategyScope: admission.strategyScope,
      alreadyCovered: true,
      verifyCoveredPoll: true
    });
    return checked.outcome;
  }
  if (commit.commitSequence <= (after ?? -1) + 1) return processCandidates(runtime, commit, [commit], coverage, startAnchor, admission.strategyScope);
  const recovered = await readGap(runtime, commit, after);
  if (recovered.status === 'failed') return recovered.outcome;
  return processCandidates(runtime, commit, [...recovered.commits, commit], coverage, startAnchor, admission.strategyScope);
}

function createRuntime<TState>(
  options: ProjectionCommitCoordinatorInput<TState>,
  stores: readonly ProjectionSourceCommitStorePort<TState>[]
): CoordinatorRuntime<TState> {
  const definitions = options.definitions.map((entry, index) =>
    Object.freeze({
      generation: entry.generation,
      store: stores[index]!,
      definition: freezeDefinition(entry.definition),
      ...(entry.joinSeedReaders ? { joinSeedReaders: Object.freeze([...entry.joinSeedReaders]) } : {}),
      ...(entry.projectionChanges !== undefined ? { projectionChanges: entry.projectionChanges } : {})
    })
  );
  return {
    options,
    definitions: Object.freeze(definitions),
    dispatchProof: createProjectionDispatchBindingProof(options.manifest),
    sourceStartAnchors: Object.freeze({ ...options.manifest.sourceStartAnchors }),
    sourceLanes: createProjectionLaneScheduler(),
    targetLanes: createProjectionLaneScheduler(),
    maxGapPages: options.maxGapPages ?? DEFAULT_MAX_GAP_PAGES,
    maxConflictRetries: options.maxConflictRetries ?? DEFAULT_MAX_CONFLICT_RETRIES,
    ownsSourceData: definitions.some(({ definition }) => Boolean(definition.joinInitializers?.length))
  };
}

function validateInput(commit: ProjectionSourceCommit, ownsSourceData: boolean): ProjectionSourceCommitValidationResult {
  if (ownsSourceData && !ownProjectionJson(commit)) return { valid: false, issues: ['commit must be plain JSON data'] };
  return validateProjectionSourceCommit(commit);
}

export function createProjectionCommitCoordinator<TState = unknown>(options: ProjectionCommitCoordinatorInput<TState>): ProjectionCommitCoordinator {
  assertOptions(options);
  const runtime = createRuntime(options, resolveCoordinatorStores(options));
  return {
    process(commit) {
      if (arguments.length !== 1) return Promise.resolve(failureOutcome('Unsupported coordinator process arguments.', [], [], true));
      const validation = validateInput(commit, runtime.ownsSourceData);
      if (!validation.valid) {
        const outcome = failureOutcome(`Invalid source commit: ${validation.issues.join(',')}`, [], [], true);
        return Promise.resolve(outcome);
      }
      return runtime.sourceLanes.run([commit.streamId], () => processInSourceLane(runtime, commit));
    },
    processPolled(commit) {
      const validation = validateInput(commit, runtime.ownsSourceData);
      if (!validation.valid) return Promise.resolve(failureOutcome('Invalid polled commit.', [], [], true));
      return runtime.sourceLanes.run([commit.streamId], () => processInSourceLane(runtime, commit, true));
    }
  };
}
