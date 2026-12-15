import { isDeepStrictEqual, types } from 'node:util';
import { isJoinSeedDeployment, type JoinSeedDeployment } from '@redemeine/projection-runtime-core';
import {
  isJoinSeedBinding,
  validateJoinInitializers,
  type JoinSeedKey,
  type ReadonlySeed
} from '@redemeine/projection/seed-contract';
import type {
  JoinSeed,
  JoinSeedProvenance
} from '@redemeine/projection';
import type { ProjectionCommitDefinitionInput } from './commitCoordinatorContracts';

export interface JoinSeedRead<TState> {
  readonly state: ReadonlySeed<TState>;
  readonly provenance: JoinSeedProvenance;
}

export interface JoinSeedReader {
  readonly binding: JoinSeedKey;
  readonly deployment: JoinSeedDeployment;
  /** Return null for a temporarily unavailable seed. Undefined is malformed. */
  readonly readOne: (aggregateId: string, signal: AbortSignal) => Promise<JoinSeedRead<unknown> | null>;
}

const declaredReaders = new WeakSet<JoinSeedReader>();

/** Bind a deployment reader without putting I/O into a projection definition. */
export function bindJoinSeedReader<TSource extends { aggregateType: string }, TSeed>(
  binding: JoinSeed<TSource, TSeed>,
  options: Pick<JoinSeedDeployment, 'seedGeneration' | 'policy'> & {
    readOne: (aggregateId: string, signal: AbortSignal) => Promise<JoinSeedRead<NoInfer<TSeed>> | null>;
  }
): JoinSeedReader {
  const { sourceAggregateType: aggregateType, from, seedName } = binding;
  const { seedGeneration, policy, readOne } = options;
  const deployment = { aggregateType, from, seedName, seedGeneration, policy };
  if (!isJoinSeedBinding(binding) || !isJoinSeedDeployment(deployment) || typeof readOne !== 'function')
    throw new Error('Invalid join seed reader configuration.');
  const reader = Object.freeze({ binding, deployment: Object.freeze(deployment), readOne });
  declaredReaders.add(reader);
  return reader;
}

export function joinSeedDeployments(readers: readonly JoinSeedReader[]): readonly JoinSeedDeployment[] {
  return readers.map((reader) => reader.deployment).sort((a, b) => (a.aggregateType < b.aggregateType ? -1 : a.aggregateType === b.aggregateType ? 0 : 1));
}

const manifestMismatch = 'Join seed bindings and readers must match the immutable manifest for this generation.';

export function assertJoinSeedConfiguration<T>(
  definition: ProjectionCommitDefinitionInput<T>,
  readers: readonly JoinSeedReader[],
  declared: readonly JoinSeedDeployment[] | undefined,
  capable: boolean
): void {
  const initializers = definition.joinInitializers ?? [];
  if (!initializers.length && !readers.length && declared === undefined) return;
  if (definition.deduplication.strategy !== 'own_record') throw new Error('Indexed join initialization requires own_record deduplication.');
  assertJoinSeedBindings(definition, readers, capable, manifestMismatch);
  if (!initializers.length || !isDeepStrictEqual(joinSeedDeployments(readers), declared)) {
    throw new Error(manifestMismatch);
  }
}

export function assertJoinSeedBindings<T>(
  definition: ProjectionCommitDefinitionInput<T>,
  readers: readonly JoinSeedReader[],
  capable: boolean,
  mismatchMessage = 'Join seed bindings require exactly one authentic reader bound to each registered token.'
): void {
  const initializers = definition.joinInitializers ?? [];
  if (!initializers.length && !readers.length) return;
  validateJoinInitializers(initializers, definition.fromStream.aggregate.aggregateType, definition.joinStreams ?? [], definition.deduplication);
  if (!capable || definition.joinMembership !== 'set-v1' || !initializers.length || readers.length !== initializers.length) {
    throw new Error('Join initialization requires an atomic seed store and exactly one reader per binding.');
  }
  if (
    readers.some((reader) => !declaredReaders.has(reader)) ||
    initializers.some(
      (init) =>
        !isJoinSeedBinding(init.binding) ||
        typeof init.initialize !== 'function' ||
        types.isAsyncFunction(init.initialize) ||
        types.isGeneratorFunction(init.initialize) ||
        readers.filter((reader) => reader.binding === init.binding).length !== 1
    )
  ) {
    throw new Error(mismatchMessage);
  }
}
