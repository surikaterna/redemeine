import {
  type ProjectionGreenfieldCommitPlan,
  type ProjectionGreenfieldCommitStore,
  type ProjectionGreenfieldWriteOutcome,
  type ProjectionSourceCommit,
  ProjectionGreenfieldSnapshotError,
  validateProjectionGreenfieldSourceCommit
} from '@redemeine/projection-runtime-core';
import type { ProjectionCommitRegistryInput } from './commitCoordinatorContracts';
import type { ProjectionCommitDispatch, ProjectionCommitDispatchOutcome, ProjectionDispatchDefinitionResult } from './commitDispatchContracts';
import { GreenfieldProcessingError, reduceGreenfieldCommit } from './greenfieldReducer';
import { type GreenfieldDefinition, normalizeGreenfieldRegistry, planGreenfieldRouting } from './greenfieldRouting';
import { GreenfieldSeedObservation } from './greenfieldSeedObservation';
import { JoinSeedTurn } from './joinSeedTurn';

/** A built projection plus its deployment's exact, externally bound seed readers. */
export type GreenfieldProjectionCommitRegistration<TState = unknown> = ProjectionCommitRegistryInput<TState>;

export interface GreenfieldProjectionCommitCoordinatorOptions<TStates extends readonly unknown[] = readonly unknown[]> {
  readonly definitions: readonly [...{ [K in keyof TStates]: GreenfieldProjectionCommitRegistration<TStates[K]> }];
  readonly store: ProjectionGreenfieldCommitStore;
}

type DefinitionOutcome = ProjectionGreenfieldWriteOutcome | { status: 'no_work' };

function reason(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

async function applyPlan(store: ProjectionGreenfieldCommitStore, plan: ProjectionGreenfieldCommitPlan): Promise<DefinitionOutcome> {
  try {
    return await store.commitProjectionSourceCommit(plan);
  } catch (error) {
    return { status: 'unresolved', reason: reason(error, 'Unknown projection write outcome.') };
  }
}

async function executeDefinition<T>(
  definition: GreenfieldDefinition<T>,
  store: ProjectionGreenfieldCommitStore,
  commit: ProjectionSourceCommit
): Promise<DefinitionOutcome | undefined> {
  let routing: ReturnType<typeof planGreenfieldRouting<T>>;
  try {
    routing = planGreenfieldRouting(definition, commit);
  } catch (error) {
    return { status: 'terminal', reason: reason(error, 'Projection routing failed.') };
  }
  const { request, routes } = routing;
  if (!routes.length) return undefined;
  if (!request.targetDocumentIds.length && !request.routedMemberships.length) return { status: 'no_work' };
  try {
    if (definition.joinSeedReaders?.length) return await executeSeeded(definition, store, commit, routing);
    const plan = await store.loadProjectionSourceCommitSnapshot(request, (snapshot) => reduceGreenfieldCommit(definition, commit, request, routes, snapshot));
    return plan ? applyPlan(store, plan) : { status: 'no_work' };
  } catch (error) {
    const status = error instanceof GreenfieldProcessingError || error instanceof ProjectionGreenfieldSnapshotError ? 'terminal' : 'retryable';
    return { status, reason: reason(error, 'Projection snapshot unavailable.') };
  }
}

async function executeSeeded<T>(
  definition: GreenfieldDefinition<T>,
  store: ProjectionGreenfieldCommitStore,
  commit: ProjectionSourceCommit,
  { request, routes }: ReturnType<typeof planGreenfieldRouting<T>>
): Promise<DefinitionOutcome> {
  const seeds = new JoinSeedTurn(definition.joinSeedReaders ?? [], performance.now());
  const observations = new GreenfieldSeedObservation(request, () => seeds.expired);
  while (!seeds.expired) {
    const observation = await store.loadProjectionSourceCommitSnapshot(request, (snapshot) =>
      observations.observe(snapshot, (edited) => reduceGreenfieldCommit(definition, commit, request, routes, snapshot, seeds, edited))
    );
    if (seeds.expired) break;
    if ('plan' in observation) return observation.plan ? applyPlan(store, observation.plan) : { status: 'no_work' };
    if (observation.need.some(({ key }) => seeds.loaded.has(key))) {
      return { status: 'terminal', reason: 'Join seed discovery made no progress.' };
    }
    // The read boundary has finished successfully, with no draft or Mongo transaction active.
    const failure = await seeds.load(observation.need);
    if (failure) return { status: failure.status === 'terminal' ? 'terminal' : 'retryable', reason: failure.reason };
  }
  return { status: 'retryable', reason: 'Join seed turn deadline exceeded.' };
}

function definitionResult<T>(entry: GreenfieldDefinition<T>, outcome: DefinitionOutcome): ProjectionDispatchDefinitionResult {
  const scope = { projectionName: entry.definition.name, projectionGeneration: entry.generation };
  if (!('reason' in outcome)) return { ...scope, outcome: { status: outcome.status, attempts: 1 } };
  const { status, reason } = outcome;
  return {
    ...scope,
    outcome: status === 'retryable' ? { status: 'transient', retryable: true, reason, attempts: 1 } : { status, retryable: false, reason, attempts: 1 }
  };
}

/**
 * Dispatches one validated turn at a time in registration order. The caller owns serialized
 * admission; after unresolved, it must not dispatch again without definitive store resolution.
 * Identities, selectors, state factories, handlers and hooks must be synchronous, deterministic
 * and side-effect-free outside staged draft/context edits. A plan may never be published.
 * The event envelope, payload and metadata received by callbacks are immutable.
 */
export function createGreenfieldProjectionCommitCoordinator<const TStates extends readonly unknown[]>(
  options: GreenfieldProjectionCommitCoordinatorOptions<TStates>
): ProjectionCommitDispatch {
  // Erase state types only after checking each input; one definition never consumes another's state.
  const { store } = options;
  const registry = normalizeGreenfieldRegistry(
    options.definitions as unknown as readonly ProjectionCommitRegistryInput[],
    store.joinSeedCapability === 'atomic-v1'
  );
  return {
    async process(input): Promise<ProjectionCommitDispatchOutcome> {
      const validated = validateProjectionGreenfieldSourceCommit(input);
      if (!validated.valid)
        return { status: 'terminal', reason: `Invalid source commit: ${validated.issues.join(', ')}`, processedSequences: [], definitions: [] };
      const commit = validated.value;
      const definitions: ProjectionDispatchDefinitionResult[] = [];
      for (const entry of registry) {
        const outcome = await executeDefinition(entry, store, commit);
        if (!outcome) continue;
        definitions.push(definitionResult(entry, outcome));
        if ('reason' in outcome) return { ...outcome, processedSequences: [], definitions };
      }
      return { status: 'completed', processedSequences: [commit.commitSequence], definitions };
    }
  };
}
