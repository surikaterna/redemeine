import type { ProjectionQueueRegistryBinding, ProjectionQueueRegistryManifest } from '@redemeine/projection-runtime-core';
import type { ClientSession, Collection, Document } from 'mongodb';
import type { AcceptedBaseline } from './acceptedBaseline';
import type { TapewormMongoRangeReader } from './tapewormMongoRangeReader';
import type { JoinedApproval, JoinedInventory } from './joinedCutover';

export interface ProjectionTransportBindingDocument extends Document {
  _id: string;
  kind: 'binding';
  queueBindingId: string;
  manifest: ProjectionQueueRegistryManifest;
  binding: ProjectionQueueRegistryBinding;
}

export interface ProjectionTransportCoverageDocument extends Document {
  _id: string;
  kind: 'coverage';
  queueBindingId: string;
  sourceId: string;
  startAnchor: number;
  sequence: number | null;
}

export interface ProjectionTransportBaselineDocument extends Document {
  _id: string;
  kind: 'baseline';
  record: AcceptedBaseline;
}

export interface ProjectionTransportProbeDocument extends Document {
  _id: string;
  kind: 'source_probe';
  queueBindingId: string;
  manifestId: string;
  sourceId: string;
  observedHighWatermark: number;
  observedAt: string;
  queueTopology: 'durable_queue_and_dlx_asserted' | 'not_checked';
  indexName: string;
}

export interface ProjectionTransportJoinedAdoptionDocument extends Document {
  _id: string;
  kind: 'joined_adoption';
  queueBindingId: string;
  manifestId: string;
  registryGeneration: string;
  approvalDigest: string;
  transportNamespace: string;
}

export interface AcceptedBaselineReadiness {
  readonly reader: TapewormMongoRangeReader;
}

export interface MongoProjectionTransportStoreOptions {
  readonly collection: Collection<ProjectionTransportDocument>;
  readonly mongoClient: { startSession(): ClientSession };
  readonly manifest: ProjectionQueueRegistryManifest;
  readonly now?: () => string;
  readonly cutoverReadiness?: AcceptedBaselineReadiness;
  readonly joinedInventories?: readonly JoinedInventory[];
  /** Provisioned with operator-only write rights; workers only read this separate collection. */
  readonly joinedApprovals?: Collection<JoinedApproval>;
}

export type ProjectionTransportDocument =
  | ProjectionTransportBindingDocument
  | ProjectionTransportCoverageDocument
  | ProjectionTransportBaselineDocument
  | ProjectionTransportProbeDocument
  | ProjectionTransportJoinedAdoptionDocument;
