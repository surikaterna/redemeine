import type {
  ProjectionCommitDefinition as AuthoredCommitDefinition,
  ProjectionDefinition as AuthoredDefinition,
  ProjectionStreamDefinition
} from '@redemeine/projection';

type ReverseStreams<TState> = {
  /** Raw indexed runtime metadata; not part of the authoring DSL. */
  reverseSubscribeStreams?: ProjectionStreamDefinition<TState>[];
};

export type ProjectionDefinition<TState = unknown> = AuthoredDefinition<TState> & ReverseStreams<TState>;
export type ProjectionCommitDefinition<TState = unknown> = AuthoredCommitDefinition<TState> & ReverseStreams<TState>;
