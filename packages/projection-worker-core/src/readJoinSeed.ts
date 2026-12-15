import {
  freezeJoinSeedProvenance,
  isJoinSeedDataRecord,
  isJoinSeedProvenance,
  type JoinSeedDeployment
} from '@redemeine/projection-runtime-core';
import type { JoinSeedRead, JoinSeedReader } from './joinSeedReaders';
import { JoinSeedStateValidationError, snapshotJoinSeedState } from './joinSeedState';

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
