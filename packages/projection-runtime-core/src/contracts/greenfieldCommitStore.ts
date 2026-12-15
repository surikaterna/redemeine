import type { ProjectionChangeTarget } from './projectionChanges';
import type { JoinSeedEdge } from './joinSeedProvenance';
import { isCanonicalProjectionUuid, type ProjectionJsonValue } from './sourceCommit';
import type { ProjectionUuidBase64Url22 } from './uuidCodec';

export interface ProjectionGreenfieldScope {
  readonly projectionName: string;
  readonly projectionGeneration: string;
}

export interface ProjectionGreenfieldMemberBinding {
  readonly aggregateType: string;
  readonly aggregateId: string;
}

export type ProjectionGreenfieldProgressPlacement = 'in_document' | 'own_record';

export interface ProjectionGreenfieldViewVersion {
  readonly revision: number;
  readonly incarnation: string;
}

export interface ProjectionGreenfieldTarget {
  readonly state: ProjectionJsonValue;
  readonly version: ProjectionGreenfieldViewVersion;
  /** Marker for the requested source only. Zero is present. */
  readonly sequence?: number;
}

export interface ProjectionGreenfieldSnapshotRequest extends ProjectionGreenfieldScope {
  readonly sourceId: string;
  readonly progressPlacement: ProjectionGreenfieldProgressPlacement;
  /** The union of direct and selector target IDs, independent of stored membership. */
  readonly targetDocumentIds: readonly string[];
  /** Saved membership to union into the initial view read and key by projectionGreenfieldMemberKey. */
  readonly routedMemberships: readonly ProjectionGreenfieldMemberBinding[];
}

export interface ProjectionGreenfieldSnapshot {
  /** Includes explicit null entries for absent views, including absent selector candidates. */
  readonly targets: ReadonlyMap<string, ProjectionGreenfieldTarget | null>;
  /** Missing rows may be omitted and mean an empty membership. */
  readonly memberships: ReadonlyMap<string, ProjectionGreenfieldMembers>;
  /**
   * For previously unread bindings edited by a handler; only valid inside the snapshot callback.
   * Prove existing members' views exist in the same observation, without reading their state or markers.
   * Reject dangling membership with ProjectionGreenfieldSnapshotError, even on a replace/clear.
   */
  loadMemberships(bindings: readonly ProjectionGreenfieldMemberBinding[]): Promise<ReadonlyMap<string, ProjectionGreenfieldMembers>>;
}

export interface ProjectionGreenfieldViewWrite {
  readonly targetDocumentId: string;
  /** Null requires absence; non-null requires both revision and incarnation to match. */
  readonly expectedVersion: ProjectionGreenfieldViewVersion | null;
  readonly nextVersion: ProjectionGreenfieldViewVersion;
  readonly state: ProjectionJsonValue;
}

export interface ProjectionGreenfieldMembers {
  /** Empty deletes the row. */
  readonly targetDocumentIds: readonly string[];
  readonly seeds?: readonly JoinSeedEdge[];
}

export interface ProjectionGreenfieldMemberWrite extends ProjectionGreenfieldMemberBinding, ProjectionGreenfieldMembers {}

export interface ProjectionGreenfieldHistoryReceipt extends ProjectionGreenfieldScope {
  readonly _id: string;
  readonly kind: 'changes';
  readonly collection: string;
  readonly sourceId: string;
  readonly commitId: string;
  readonly commitSequence: number;
  readonly applicationId: string;
  readonly targets: readonly (ProjectionChangeTarget & {
    readonly previousRevision: number | null;
    readonly revision: number;
  })[];
}

export interface ProjectionGreenfieldCommitPlan extends ProjectionGreenfieldScope {
  readonly applicationId: string;
  readonly sourceId: string;
  readonly commitId: string;
  readonly commitSequence: number;
  readonly progressPlacement: ProjectionGreenfieldProgressPlacement;
  readonly sourceProgressKey: ProjectionUuidBase64Url22;
  /** Each view write also sets its source marker to commitSequence, preserving other markers. */
  readonly views: readonly ProjectionGreenfieldViewWrite[];
  readonly members: readonly ProjectionGreenfieldMemberWrite[];
  readonly history?: ProjectionGreenfieldHistoryReceipt;
}

export type ProjectionGreenfieldWriteOutcome =
  | { readonly status: 'committed' }
  | { readonly status: 'retryable' | 'terminal' | 'unresolved'; readonly reason: string };

/** Allows adapters to distinguish corrupt state from an unavailable read snapshot. */
export class ProjectionGreenfieldSnapshotError extends Error {}

/** Called under the single serialized owner. Never reads history for planning or resolution. */
export interface ProjectionGreenfieldCommitStore {
  /** Attests to reading and atomically persisting membership provenance with the owning view writes. */
  readonly joinSeedCapability?: 'atomic-v1';
  /**
   * Invoke plan once using a coherent majority-committed observation at least as recent as
   * the owner's confirmed writes. A direct inline turn can use one majority view find.
   * Any additional membership reads must share that observation. No mutations here.
   * The returned plan/no-work is usable only after the snapshot call succeeds.
   */
  loadProjectionSourceCommitSnapshot<T>(request: ProjectionGreenfieldSnapshotRequest, plan: (snapshot: ProjectionGreenfieldSnapshot) => Promise<T>): Promise<T>;

  /**
   * Commit all records atomically and acknowledge only durable success. A zero-match
   * expected version is retryable, never an upsert. Any thrown/unknown write outcome is
   * unresolved unless the adapter has proved nonapplication and no late publication.
   * Bounded resolution is of the original operation, not a resubmitted plan.
   */
  commitProjectionSourceCommit(plan: ProjectionGreenfieldCommitPlan): Promise<ProjectionGreenfieldWriteOutcome>;
}

export function isProjectionGreenfieldIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/[\uD800-\uDFFF]/u.test(value);
}

export function isProjectionGreenfieldSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function scopedKey(kind: string, scope: ProjectionGreenfieldScope, ...ids: readonly string[]): string {
  const parts = [scope.projectionName, scope.projectionGeneration, ...ids];
  if (!parts.every(isProjectionGreenfieldIdentifier)) throw new Error('Invalid greenfield storage key identity.');
  return JSON.stringify([kind, ...parts]);
}

export function projectionGreenfieldMemberKey(scope: ProjectionGreenfieldScope, binding: ProjectionGreenfieldMemberBinding): string {
  return scopedKey('members', scope, binding.aggregateType, binding.aggregateId);
}

export function projectionGreenfieldCursorKey(scope: ProjectionGreenfieldScope, targetDocumentId: string, sourceId: string): string {
  if (!isCanonicalProjectionUuid(sourceId)) throw new Error('Invalid greenfield source UUID.');
  return scopedKey('cursor', scope, targetDocumentId, sourceId);
}

export function projectionGreenfieldHistoryKey(scope: ProjectionGreenfieldScope, sourceId: string, commitId: string, applicationId: string): string {
  if (![sourceId, commitId, applicationId].every(isCanonicalProjectionUuid)) throw new Error('Invalid greenfield receipt UUID.');
  return scopedKey('changes', scope, sourceId, commitId, applicationId);
}
