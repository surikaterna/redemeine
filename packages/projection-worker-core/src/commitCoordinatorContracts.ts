import type {
  ProjectionCommitDefinition,
  ProjectionCompleteCommitRangeReader,
  ProjectionQueueRegistryManifest,
  ProjectionSourceCommit,
  ProjectionSourceCommitStorePort,
  ProjectionSourceOrderPort
} from '@redemeine/projection-runtime-core';
import type { ProjectionStateValidation } from './projectionCommitReducer';
import type { JoinSeedReader } from './joinSeedReaders';

export interface ProjectionCommitRegistryDefinition<TState = unknown> {
  readonly generation: string;
  readonly definition: ProjectionCommitDefinition<TState>;
  /** Enables history for this generation and names its logical target collection. */
  readonly projectionChanges?: string;
  readonly joinSeedReaders?: readonly JoinSeedReader[];
}

export type ProjectionCommitDefinitionInput<TState = unknown> = ProjectionCommitDefinition<TState>;
export type ProjectionCommitRegistryInput<TState = unknown> = ProjectionCommitRegistryDefinition<TState>;

export type ProjectionDefinitionCommitOutcome =
  | { status: 'committed' | 'deduplicated'; attempts: number }
  | { status: 'conflict' | 'transient' | 'ambiguous'; retryable: true; reason: string; attempts: number }
  | { status: 'terminal'; retryable: false; reason: string; attempts: number };

export interface ProjectionDefinitionCommitResult {
  readonly projectionName: string;
  readonly projectionGeneration: string;
  readonly outcome: ProjectionDefinitionCommitOutcome;
}

export type ProjectionCommitCoordinatorOutcome =
  | { status: 'completed'; processedSequences: readonly number[]; definitions: readonly ProjectionDefinitionCommitResult[] }
  | {
      status: 'retryable' | 'terminal';
      reason: string;
      processedSequences: readonly number[];
      definitions: readonly ProjectionDefinitionCommitResult[];
    };

export interface ProjectionCommitCoordinatorOptions<TState = unknown> {
  readonly queueBindingId: string;
  readonly manifest: ProjectionQueueRegistryManifest;
  readonly definitions: readonly ProjectionCommitRegistryDefinition<TState>[];
  readonly store: ProjectionSourceCommitStorePort<TState>;
  readonly sourceOrder: ProjectionSourceOrderPort;
  /** With any join initializer, the reader transfers complete result graphs for in-place freezing. */
  readonly rangeReader: ProjectionCompleteCommitRangeReader;
  readonly maxCommits: number;
  readonly maxBytes: number;
  readonly maxGapPages?: number;
  readonly maxConflictRetries?: number;
  /** Opt-in diagnostics, independent of whether the generation records history. */
  readonly stateValidation?: ProjectionStateValidation;
}

export interface ProjectionCommitStoreBinding<TState = unknown> {
  readonly projectionName: string;
  readonly projectionGeneration: string;
  readonly store: ProjectionSourceCommitStorePort<TState>;
}

export type ProjectionCommitCoordinatorInput<TState = unknown> = Omit<ProjectionCommitCoordinatorOptions<TState>, 'definitions' | 'store'> & {
  readonly definitions: readonly ProjectionCommitRegistryInput<TState>[];
} & (
  | { readonly store: ProjectionSourceCommitStorePort<TState>; readonly storeBindings?: never }
  | { readonly store?: never; readonly storeBindings: readonly ProjectionCommitStoreBinding<TState>[] }
);

export interface ProjectionCommitCoordinator {
  /**
   * With any join initializer, handing off a commit transfers its entire normalized JSON
   * graph (including aliases) for in-place freezing, before asynchronous dispatch.
   * Callers must not mutate transferred data. Without seed initializers, input stays borrowed.
   */
  process(commit: ProjectionSourceCommit): Promise<ProjectionCommitCoordinatorOutcome>;
  /** Same commit-graph ownership contract as process. */
  processPolled(commit: ProjectionSourceCommit): Promise<ProjectionCommitCoordinatorOutcome>;
}
