export type {
  Checkpoint,
  ProjectionAtomicWrite,
  ProjectionDedupeWrite,
  IProjectionStore,
  IProjectionLinkStore,
  ProjectionStoreAtomicManyCommittedResult,
  ProjectionStoreAtomicManyRejectedResult,
  ProjectionStoreAtomicManyResult,
  ProjectionStoreRfc6902Operation,
  ProjectionStoreFailureCategory,
  ProjectionStoreWriteFailure,
  ProjectionStoreWritePrecondition,
  ProjectionStoreFullDocumentWrite,
  ProjectionStorePatchDocumentWrite,
  ProjectionStoreDocumentWrite,
  ProjectionStoreDedupeWrite,
  ProjectionStoreAtomicWrite,
  ProjectionStoreCommitAtomicManyRequest
} from './contracts';

export type {
  MongoCollectionLike,
  MongoProjectionStoreOptions,
  MongoPatchPlanTelemetryEvent,
  MongoSourceCommitPatchPlanEvent,
  MongoPatchPlanMode,
  MongoProjectionLinkStoreOptions,
  MongoProjectionDedupeWarning,
  MongoSourceCommitReconciliation,
  MongoProjectionChangesRecord,
  ProjectionDocumentRecord,
  ProjectionDedupeRecord,
  ProjectionLinkRecord,
  ProjectionJoinMembershipRecord
} from './types';
export { OWN_PROGRESS_INDEX } from './store/sourceCommitReadiness';

export { MongoProjectionStore } from './MongoProjectionStore';
export { MongoGreenfieldProjectionStore, type MongoGreenfieldCommitResolution } from './MongoGreenfieldProjectionStore';
export type { MongoGreenfieldProjectionRegistration, MongoGreenfieldProjectionStoreOptions } from './greenfield/namespaces';
export { MongoProjectionLinkStore, toLinkId } from './MongoProjectionLinkStore';
export {
  patch6902ToMongoUpdatePlan
} from './patch6902ToMongoUpdatePlan';
export { createPatchPlanTelemetryReport } from './patchPlanTelemetryReport';
export type {
  MongoPatchPlanTelemetryReport,
  MongoPatchPlanModeSummary,
  MongoPatchLengthStats
} from './patchPlanTelemetryReport';
export type {
  MongoPatchCompiledPlan,
  MongoPatchFallbackPlan,
  MongoPatchUpdatePlan
} from './patch6902ToMongoUpdatePlan';
