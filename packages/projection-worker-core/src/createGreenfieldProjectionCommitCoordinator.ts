import {
  type ProjectionGreenfieldCommitPlan,
  type ProjectionGreenfieldCommitStore,
  type ProjectionGreenfieldWriteOutcome,
  type ProjectionSourceCommit,
  ProjectionGreenfieldSnapshotError,
  requestGreenfieldViewEdits,
  validateProjectionGreenfieldSourceCommit
} from '@redemeine/projection-runtime-core';
import type { ProjectionCommitRegistryInput } from './commitCoordinatorContracts';
import type { ProjectionCommitDispatch, ProjectionCommitDispatchOutcome, ProjectionDispatchDefinitionResult } from './commitDispatchContracts';
import { GreenfieldProcessingError, reduceGreenfieldCommit, type TakeOwnedGreenfieldCapture } from './greenfieldReducer';
import { type GreenfieldDefinition, normalizeGreenfieldRegistry, planGreenfieldRouting } from './greenfieldRouting';

export interface GreenfieldProjectionCommitCoordinatorOptions<TStates extends readonly unknown[] = readonly unknown[]> {
  readonly definitions: readonly [...{ [K in keyof TStates]: ProjectionCommitRegistryInput<TStates[K]> }];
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

async function executeDefinition<T>(definition: GreenfieldDefinition<T>, store: ProjectionGreenfieldCommitStore,
  commit: ProjectionSourceCommit, takeOwned?: TakeOwnedGreenfieldCapture): Promise<DefinitionOutcome | undefined> {
  let routing: ReturnType<typeof planGreenfieldRouting<T>>;
  try {
    routing = planGreenfieldRouting(definition, commit);
  } catch (error) {
    return { status: 'terminal', reason: reason(error, 'Projection routing failed.') };
  }
  const { request, routes } = routing;
  if (!routes.length) return undefined;
  if (!request.targetDocumentIds.length && !request.routedMemberships.length) return { status: 'no_work' };
  requestGreenfieldViewEdits(request);
  let plan: ProjectionGreenfieldCommitPlan | undefined;
  try {
    plan = await store.loadProjectionSourceCommitSnapshot(request,
      (snapshot) => reduceGreenfieldCommit(definition, commit, request, routes, snapshot, takeOwned));
  } catch (error) {
    const status = error instanceof GreenfieldProcessingError || error instanceof ProjectionGreenfieldSnapshotError ? 'terminal' : 'retryable';
    return { status, reason: reason(error, 'Projection snapshot unavailable.') };
  }
  return plan ? applyPlan(store, plan) : { status: 'no_work' };
}

function definitionResult<T>(entry: GreenfieldDefinition<T>, outcome: DefinitionOutcome): ProjectionDispatchDefinitionResult {
  const scope = { projectionName: entry.definition.name, projectionGeneration: entry.generation };
  if (!('reason' in outcome)) return { ...scope, outcome: { status: outcome.status, attempts: 1 } };
  const { status, reason } = outcome;
  return { ...scope, outcome: status === 'retryable'
    ? { status: 'transient', retryable: true, reason, attempts: 1 }
    : { status, retryable: false, reason, attempts: 1 } };
}

/**
 * Dispatches one validated turn at a time in registration order. The caller owns serialized
 * admission; after unresolved, it must not dispatch again without definitive store resolution.
 * Identities, selectors, initializers, handlers and hooks must be synchronous, deterministic
 * and side-effect-free outside staged draft/context edits. A plan may never be published.
 * The event envelope, payload and metadata received by callbacks are immutable.
 */
export function createGreenfieldProjectionCommitCoordinator<const TStates extends readonly unknown[]>(
  options: GreenfieldProjectionCommitCoordinatorOptions<TStates>
): ProjectionCommitDispatch {
  return composeGreenfieldDispatch(options);
}

/** Source-linked by the private hosted composition, not a package export. */
export function composeGreenfieldDispatch<const TStates extends readonly unknown[]>(
  options: GreenfieldProjectionCommitCoordinatorOptions<TStates>, takeOwned?: TakeOwnedGreenfieldCapture
): ProjectionCommitDispatch {
  // Erase state types only after checking each input; one definition never consumes another's state.
  const registry = normalizeGreenfieldRegistry(options.definitions as unknown as readonly ProjectionCommitRegistryInput[]);
  const { store } = options;
  return {
    async process(input): Promise<ProjectionCommitDispatchOutcome> {
      const validated = validateProjectionGreenfieldSourceCommit(input);
      if (!validated.valid) return { status: 'terminal', reason: `Invalid source commit: ${validated.issues.join(', ')}`,
        processedSequences: [], definitions: [] };
      const commit = validated.value;
      const definitions: ProjectionDispatchDefinitionResult[] = [];
      for (const entry of registry) {
        const outcome = await executeDefinition(entry, store, commit, takeOwned);
        if (!outcome) continue;
        definitions.push(definitionResult(entry, outcome));
        if ('reason' in outcome) return { ...outcome, processedSequences: [], definitions };
      }
      return { status: 'completed', processedSequences: [commit.commitSequence], definitions };
    }
  };
}
