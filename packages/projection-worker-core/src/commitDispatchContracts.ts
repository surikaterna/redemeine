import type { ProjectionSourceCommit } from '@redemeine/projection-runtime-core';

export type ProjectionDispatchDefinitionOutcome =
  | { status: 'committed' | 'no_work'; attempts: number }
  | { status: 'transient'; retryable: true; reason: string; attempts: number }
  | { status: 'terminal' | 'unresolved'; retryable: false; reason: string; attempts: number };

export interface ProjectionDispatchDefinitionResult {
  readonly projectionName: string;
  readonly projectionGeneration: string;
  readonly outcome: ProjectionDispatchDefinitionOutcome;
}

export type ProjectionCommitDispatchOutcome = {
  readonly processedSequences: readonly number[];
  readonly definitions: readonly ProjectionDispatchDefinitionResult[];
} & ({ status: 'completed' } | { status: 'retryable' | 'terminal' | 'unresolved'; reason: string; replayRequired?: true });

/** Transport-agnostic greenfield dispatch under a single serialized owner. */
export interface ProjectionCommitDispatch {
  process(commit: ProjectionSourceCommit): Promise<ProjectionCommitDispatchOutcome>;
}
