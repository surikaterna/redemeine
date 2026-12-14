import { type ProjectionGreenfieldCommitStore, validateProjectionGreenfieldSourceCommit } from '@redemeine/projection-runtime-core';
import type { ProjectionCommitRegistryInput } from './commitCoordinatorContracts';
import type { ProjectionCommitDispatch, ProjectionCommitDispatchOutcome, ProjectionDispatchDefinitionResult } from './commitDispatchContracts';
import { reserveDefinition } from './greenfieldDefinitionTurn';
import { type DefinitionOutcome, GreenfieldReservations } from './greenfieldReservations';
import { type GreenfieldDefinition, normalizeGreenfieldRegistry } from './greenfieldRouting';

/** A built projection plus its deployment's exact, externally bound seed readers. */
export type GreenfieldProjectionCommitRegistration<TState = unknown> = ProjectionCommitRegistryInput<TState>;

export interface GreenfieldProjectionCommitCoordinatorOptions<TStates extends readonly unknown[] = readonly unknown[]> {
  readonly definitions: readonly [...{ [K in keyof TStates]: GreenfieldProjectionCommitRegistration<TStates[K]> }];
  readonly store: ProjectionGreenfieldCommitStore;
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
  const reservations = new GreenfieldReservations();
  const registry = normalizeGreenfieldRegistry(
    options.definitions as unknown as readonly ProjectionCommitRegistryInput[],
    store.joinSeedCapability === 'atomic-v1'
  );
  return {
    async process(input): Promise<ProjectionCommitDispatchOutcome> {
      const validated = validateProjectionGreenfieldSourceCommit(input);
      const keys = validated.valid ? ['host', `source:${validated.value.streamId}`] : ['host'];
      const definitions: ProjectionDispatchDefinitionResult[] = [];
      const processedSequences: number[] = [];
      // Reserve FIFO position at admission, not after waiting for a source predecessor.
      // The store still requires a single owner and a single outstanding write.
      const failure = await reservations.run(keys, async () => {
        if (!validated.valid) return { status: 'terminal', reason: `Invalid source commit: ${validated.issues.join(', ')}` };
        for (const entry of registry) {
          const outcome = await reserveDefinition(reservations, entry, store, validated.value);
          if (!outcome) continue;
          definitions.push(definitionResult(entry, outcome));
          if ('reason' in outcome) return outcome;
        }
        processedSequences.push(validated.value.commitSequence);
        return undefined;
      });
      if (failure && 'reason' in failure) return { ...failure, processedSequences, definitions };
      return { status: 'completed', processedSequences, definitions };
    }
  };
}
