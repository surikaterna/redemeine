import type { ProjectionCommitDefinition } from '@redemeine/projection-runtime-core';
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
