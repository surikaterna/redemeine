import {
  type ProjectionGreenfieldCommitStore,
  type ProjectionGreenfieldSnapshotRequest,
  type ProjectionSourceCommit,
  validateProjectionGreenfieldSourceCommit
} from '@redemeine/projection-runtime-core';
import type { ProjectionCommitRegistryInput } from './commitRegistrationContracts';
import type { ProjectionCommitDispatch, ProjectionCommitDispatchOutcome, ProjectionDispatchDefinitionResult } from './commitDispatchContracts';
import { reserveDefinition } from './greenfieldDefinitionTurn';
import { directPreparation } from './greenfieldDirectDelivery';
import { type DefinitionOutcome, GreenfieldReservations } from './greenfieldReservations';
import { type GreenfieldDefinition, normalizeGreenfieldRegistry } from './greenfieldRouting';

type ExecutionScope = Pick<ProjectionGreenfieldSnapshotRequest, 'projectionName' | 'projectionGeneration' | 'progressPlacement'>;

/** A built projection plus its deployment's exact, externally bound seed readers. */
export type GreenfieldProjectionCommitRegistration<TState = unknown> = ProjectionCommitRegistryInput<TState>;

export interface GreenfieldProjectionCommitCoordinatorOptions<TStates extends readonly unknown[] = readonly unknown[]> {
  readonly definitions: readonly [...{ [K in keyof TStates]: GreenfieldProjectionCommitRegistration<TStates[K]> }];
  /** Default 1. Width 2 requires positive namespace proof and a separate, owner-fenced context. */
  readonly definitionWidth?: 1 | 2;
  readonly store: ProjectionGreenfieldCommitStore & {
    /** Return a distinct context only for disjoint physical scopes. It must share the owner's
     * causal clock and synchronously fence all new operations on either context's uncertainty. */
    independentContext?(left: ExecutionScope, right: ExecutionScope): ProjectionGreenfieldCommitStore | undefined;
  };
}

function definitionResult<T>(entry: GreenfieldDefinition<T>, outcome: DefinitionOutcome): ProjectionDispatchDefinitionResult {
  const registration = scope(entry);
  if (!('reason' in outcome)) return { ...registration, outcome: { status: outcome.status, attempts: 1 } };
  const { status, reason } = outcome;
  return {
    ...registration,
    outcome: status === 'retryable' ? { status: 'transient', retryable: true, reason, attempts: 1 } : { status, retryable: false, reason, attempts: 1 }
  };
}

type Turn = { entry: GreenfieldDefinition<unknown>; store: ProjectionGreenfieldCommitStore };

function scope<T>(entry: GreenfieldDefinition<T>) {
  return { projectionName: entry.definition.name, projectionGeneration: entry.generation };
}

function executionScope(entry: Turn['entry']): ExecutionScope {
  return { ...scope(entry), progressPlacement: entry.progressPlacement };
}

function batches(registry: readonly Turn['entry'][], store: GreenfieldProjectionCommitCoordinatorOptions['store'], width = 1) {
  if (width !== 1 && width !== 2) throw new Error('Invalid greenfield definition width.');
  const groups: Turn[][] = [];
  for (let i = 0; i < registry.length; i++) {
    const left = registry[i]!;
    const right = registry[i + 1];
    const group: Turn[] = [{ entry: left, store }];
    groups.push(group);
    // Seed readers can consult arbitrary producers, even outside the named binding.
    if (width === 1 || !right || left.joinSeedReaders?.length || right.joinSeedReaders?.length) continue;
    if (left.definition.name === right.definition.name || (left.projectionChanges && left.projectionChanges === right.projectionChanges)) continue;
    const sibling = store.independentContext?.(executionScope(left), executionScope(right));
    if (!sibling || sibling === store) continue;
    group.push({ entry: right, store: sibling });
    i++;
  }
  return groups;
}

async function runBatch(group: Turn[], reservations: GreenfieldReservations, commit: ProjectionSourceCommit, results: ProjectionDispatchDefinitionResult[]) {
  const outcomes = await Promise.allSettled(group.map(async ({ entry, store }) => reserveDefinition(reservations, entry, store, commit)));
  const priority = { retryable: 1, terminal: 2, unresolved: 3 };
  let failure: Extract<DefinitionOutcome, { reason: string }> | undefined;
  for (const [index, result] of outcomes.entries()) {
    const outcome: DefinitionOutcome | undefined =
      result.status === 'fulfilled' ? result.value : { status: 'unresolved', reason: 'Unexpected projection turn failure.' };
    if (!outcome) continue;
    results.push(definitionResult(group[index]!.entry, outcome));
    if ('reason' in outcome && (!failure || priority[outcome.status] > priority[failure.status])) failure = outcome;
  }
  return failure;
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
): ProjectionCommitDispatch & { readonly prepareDirect: ReturnType<typeof directPreparation> } {
  return composeGreenfieldDispatch(options);
}

/** Only the hosted composition can supply decoded targets. */
export function composeGreenfieldDispatch<const TStates extends readonly unknown[]>(
  options: GreenfieldProjectionCommitCoordinatorOptions<TStates>,
  takeOwned?: import('./greenfieldReducer').TakeOwnedGreenfieldCapture
): ProjectionCommitDispatch & { readonly prepareDirect: ReturnType<typeof directPreparation> } {
  // Erase state types only after checking each input; one definition never consumes another's state.
  const { store } = options;
  const reservations = new GreenfieldReservations();
  const registry = normalizeGreenfieldRegistry(
    options.definitions as unknown as readonly ProjectionCommitRegistryInput[],
    store.joinSeedCapability === 'atomic-v1'
  ).map((entry) => ({ ...entry, takeOwned }));
  const { definitionWidth } = options;
  const groups = batches(registry, store, definitionWidth);
  return {
    prepareDirect: definitionWidth === 2 ? undefined : directPreparation(registry),
    async process(input): Promise<ProjectionCommitDispatchOutcome> {
      const validated = validateProjectionGreenfieldSourceCommit(input);
      const keys = validated.valid ? ['host', `source:${validated.value.streamId}`] : ['host'];
      const definitions: ProjectionDispatchDefinitionResult[] = [];
      const processedSequences: number[] = [];
      let started = 0;
      // Reserve FIFO position at admission, not after waiting for a source predecessor.
      const failure = await reservations.run(keys, async () => {
        if (!validated.valid) return { status: 'terminal', reason: `Invalid source commit: ${validated.issues.join(', ')}` };
        for (const group of groups) {
          started++;
          const outcome = await runBatch(group, reservations, validated.value, definitions);
          if (outcome) return outcome;
        }
        processedSequences.push(validated.value.commitSequence);
        return undefined;
      });
      if (failure && 'reason' in failure) {
        // Proof cannot cover an unstarted tail or a fenced peer reporting the same uncertainty.
        const replayRequired = failure.status === 'unresolved' && started > 0 && (started < groups.length || groups[started - 1]!.length > 1);
        return { ...failure, processedSequences, definitions, ...(replayRequired && { replayRequired: true }) };
      }
      return { status: 'completed', processedSequences, definitions };
    }
  };
}
