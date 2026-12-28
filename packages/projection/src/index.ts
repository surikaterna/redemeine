export type { Checkpoint, ProjectionEvent, EventBatch, Cursor } from './types';
export type { FactoryFreeBuilder, FactoryFreeCommitBuilder } from './projectionTypes';
export type {
  ProjectionInDocumentDeduplication,
  ProjectionOwnRecordDeduplication,
  ProjectionNoDeduplication,
  ProjectionDeduplicationStrategy
} from './deduplication';
export {
  createProjection,
  inherit
} from './createProjection';
export type {
  AggregateDefinition,
  AggregateEventPayloadMap,
  AggregateEventKeys,
  AggregateEventPayloadByKey,
  AggregateStateOf,
  InheritToken,
  InheritExtended,
  MirrorableAggregateSource,
  ProjectionContext,
  ProjectionCandidateSelector,
  ProjectionCandidateSelectors,
  ProjectionHandler,
  ProjectionHandlers,
  ProjectionStreamDefinition,
  JoinStreamDefinition,
  ProjectionDefinition,
  ProjectionBuilder,
  ProjectionCommitDefinition,
  ProjectionCommitBuilder,
  ProjectionHooks
} from './createProjection';
export {
  reverseSemanticsContract,
  createReverseSemanticsContract
} from './reverseSemanticsContract';
export type {
  ReverseSemanticsOperation,
  ReverseSemanticsContract
} from './reverseSemanticsContract';
export { joinInitializer } from './joinSeed';
export type { JoinSeed, JoinSeedEventCoverage, JoinSeedInitializeInfo, JoinSeedPosition, JoinSeedProvenance } from './joinSeed';
