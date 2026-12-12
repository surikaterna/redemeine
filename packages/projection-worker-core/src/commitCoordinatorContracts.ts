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

type PrimaryAggregate<TState> = ProjectionCommitDefinition<TState>['fromStream']['aggregate'];

/** Registration uses the primary aggregate's routing identity, not its aggregate state factory. */
export type ProjectionCommitDefinitionInput<TState = unknown> = Omit<ProjectionCommitDefinition<TState>, 'fromStream'> & {
  fromStream: Omit<ProjectionCommitDefinition<TState>['fromStream'], 'aggregate'> & {
    aggregate: Pick<PrimaryAggregate<TState>, 'aggregateType'> & Partial<PrimaryAggregate<TState>>;
  };
};

export type ProjectionCommitRegistryInput<TState = unknown> = Omit<ProjectionCommitRegistryDefinition<TState>, 'definition'> & {
  readonly definition: ProjectionCommitDefinitionInput<TState>;
};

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
  process(commit: ProjectionSourceCommit): Promise<ProjectionCommitCoordinatorOutcome>;
  processPolled(commit: ProjectionSourceCommit): Promise<ProjectionCommitCoordinatorOutcome>;
}
