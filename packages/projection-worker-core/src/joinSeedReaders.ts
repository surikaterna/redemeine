import { isDeepStrictEqual, types } from 'node:util';
import {
  freezeJoinSeedProvenance,
  isJoinSeedDataRecord,
  isJoinSeedDeployment,
  isJoinSeedProvenance,
  type JoinSeedDeployment
} from '@redemeine/projection-runtime-core';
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
import { JoinSeedStateValidationError, snapshotJoinSeedState } from './joinSeedState';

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

export const SEED_TIMEOUT_MS = 5_000;
const invalidSeed = (): SeedReadOutcome => ({ status: 'terminal', reason: 'Invalid join seed identity, coverage or state.' });

type SeedReadOutcome = { status: 'loaded'; seed: JoinSeedRead<unknown>; bytes: number } | { status: 'transient' | 'terminal'; reason: string };

function checkSeed(result: unknown, config: JoinSeedDeployment, aggregateId: string): SeedReadOutcome {
  if (result === null) return { status: 'transient', reason: 'Join seed is not available.' };
  if (!isJoinSeedDataRecord(result) || !Object.hasOwn(result, 'state') || !Object.hasOwn(result, 'provenance')) return invalidSeed();
  const rawState = result.state;
  const p = result.provenance;
  if (!isJoinSeedDataRecord(p)) return invalidSeed();
  const missingPosition = !Object.hasOwn(p, 'position') || p.position === undefined;
  const proof = missingPosition ? { ...p, position: { kind: 'unknown' } } : p;
  if (
    !isJoinSeedProvenance(proof) ||
    proof.aggregateType !== config.aggregateType ||
    proof.aggregateId !== aggregateId ||
    proof.from !== config.from ||
    proof.seedName !== config.seedName ||
    proof.seedGeneration !== config.seedGeneration
  )
    return invalidSeed();
  const provenance = freezeJoinSeedProvenance(proof);
  const captured = snapshotJoinSeedState(rawState);
  if (config.policy === 'proven' && provenance.position.kind === 'unknown') {
    return { status: 'transient', reason: 'Join seed is missing required source coverage.' };
  }
  if (config.policy === 'bestEffort' && (missingPosition || provenance.position.kind !== 'unknown')) {
    return { status: 'terminal', reason: 'Best-effort join seed reader must report explicit unknown coverage.' };
  }
  return { status: 'loaded', bytes: captured.bytes, seed: Object.freeze({ state: captured.state, provenance }) };
}

export async function readJoinSeed(reader: JoinSeedReader, aggregateId: string, remainingMs: number): Promise<SeedReadOutcome> {
  if (remainingMs <= 0) return { status: 'transient', reason: 'Join seed turn deadline exceeded.' };
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let result: JoinSeedRead<unknown> | null;
  try {
    result = await Promise.race([
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new Error('Join seed read timed out.'));
        }, remainingMs);
      }),
      reader.readOne(aggregateId, controller.signal)
    ]);
  } catch {
    return { status: 'transient', reason: 'Join seed reader failed or timed out.' };
  } finally {
    clearTimeout(timeout);
  }
  try {
    return checkSeed(result, reader.deployment, aggregateId);
  } catch (error) {
    return { status: 'terminal', reason: error instanceof JoinSeedStateValidationError ? error.message : 'Invalid join seed reader result.' };
  }
}
