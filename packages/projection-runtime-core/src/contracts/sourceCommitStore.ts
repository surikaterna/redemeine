import { isCanonicalProjectionUuid, type ProjectionSourceCommit } from './sourceCommit';
import { assertJoinIdentifier, JoinTurnBudget, type ProjectionJoinMembership, type ProjectionJoinMembershipFence, validateJoinMembershipFences } from './joinMembership';
import type { ProjectionUuidBase64Url22 } from './uuidCodec';
import {
  type ProjectionChangesAppend,
  type ProjectionChangesEmptyReceipt,
  type ProjectionChangesRecord,
  type ProjectionChangesReceiptStatus,
  type ProjectionChangesSourceIdentity,
  type ProjectionChangeTransition,
  validateProjectionChangesAppend
} from './projectionChanges';

/** Advisory ordered state patches; older adapters can persist the authoritative final document. */
export type ProjectionSourceCommitStatePatch =
  | { readonly kind: 'ordered'; readonly transitions: readonly ProjectionChangeTransition[] }
  | { readonly kind: 'full'; readonly reason: 'nonportable-state' | 'unrepresentable-patch' };

export interface ProjectionSourceCommitDocument<TState = unknown> {
  targetDocumentId: string;
  expectedRevision: number | null;
  finalDocument: TState;
  statePatch?: ProjectionSourceCommitStatePatch;
  /** Original legacy fields observed before the first v2 write; absence is significant. */
  legacyOriginal?: ProjectionLegacyDocumentOriginal<TState>;
}

export interface ProjectionLegacyDocumentOriginal<TState> {
  state: TState;
  updatedAt?: string;
  checkpoint?: unknown;
}

export interface ProjectionSourceCommitLink {
  operation: 'subscribe' | 'unsubscribe';
  targetDocumentId: string;
  aggregateType: string;
  aggregateId: string;
  /** Revision observed while routing. Null means that no membership existed. */
  expectedRevision: number | null;
}

export interface ProjectionInDocumentTargetProgress {
  targetDocumentId: string;
  expected: Readonly<Record<ProjectionUuidBase64Url22, number>>;
  final: Readonly<Record<ProjectionUuidBase64Url22, number>>;
}

export interface ProjectionInDocumentCommitProgress {
  strategy: 'in_document';
  targets: readonly ProjectionInDocumentTargetProgress[];
  warnings?: { warnAtSourceCount?: number; warnAtMetadataBytes?: number };
}

export interface ProjectionOwnRecordCommitProgress {
  strategy: 'own_record';
  source: {
    sourceId: string;
    expectedSequence: number | null;
    finalSequence: number;
    /** Accepted B, inserted with the first post-cutover progress row. */
    baselineSequence?: number;
  };
  warnings?: { warnAtSourceCount?: number; warnAtMetadataBytes?: number };
}

export interface ProjectionNoCommitProgress {
  strategy: 'none';
}

export type ProjectionSourceCommitProgress =
  | ProjectionInDocumentCommitProgress
  | ProjectionOwnRecordCommitProgress
  | ProjectionNoCommitProgress;

export interface CommitProjectionSourceCommitRequest<TState = unknown> {
  version: 1;
  /** Coordinator-managed set turns require the originating store's exact read snapshot at commit. */
  mode: 'atomic-all' | 'atomic-all-joined-witnessed';
  /** Opaque identity of the exact snapshot read used by the reducer. Required only in witnessed mode. */
  readonly joinedCommitReadId?: string;
  projectionName: string;
  projectionGeneration: string;
  commit: ProjectionSourceCommit;
  finalDocuments: readonly ProjectionSourceCommitDocument<TState>[];
  stagedLinks: readonly ProjectionSourceCommitLink[];
  /** Set-v1 replaces scalar links; includes unchanged and absent observations. */
  joinMembershipFences?: readonly ProjectionJoinMembershipFence[];
  /** Joined candidates omitted because they were absent; must remain absent through the atomic write. */
  absentCandidateDocumentIds?: readonly string[];
  joinSeedVersion?: 1;
  progress: ProjectionSourceCommitProgress;
  additionalWrites?: readonly [ProjectionChangesAppend];
  /** Enables strict state diagnostics even for an internally captured request. */
  validateStateChanges?: true;
}

export interface CommitProjectionSourceCommitCommitted {
  version: 1;
  status: 'committed';
  /** True when this result acknowledges a reliable turn committed by an earlier invocation. */
  replayed?: true;
  commitSequence: number;
  documentRevisions: Readonly<Record<string, number>>;
  linkRevisions: Readonly<Record<string, number>>;
  progress: ProjectionSourceCommitProgress;
  additionalWrites?: readonly [ProjectionChangesRecord];
  /** Durable proof for a recording turn that produced no target transitions. */
  emptyChangeReceipt?: ProjectionChangesEmptyReceipt;
}

export interface CommitProjectionSourceCommitRejected {
  version: 1;
  status: 'rejected';
  category: 'conflict' | 'transient' | 'terminal';
  retryable: boolean;
  reason: string;
}

export type CommitProjectionSourceCommitResult =
  | CommitProjectionSourceCommitCommitted
  | CommitProjectionSourceCommitRejected;

/** One store owns one set-v1 projection generation. */
export interface JoinedSourceCommitScope {
  readonly projectionName: string;
  readonly projectionGeneration: string;
  readonly joinSeedVersion?: 1;
}

export interface ProjectionSourceCommitStorePort<TState = unknown> {
  /** Closed set-v1 ports identify their registration without disclosing any owned resources. */
  readonly joinedSourceCommitScope?: JoinedSourceCommitScope | undefined;
  /** Explicit opt-in; adapters must preserve receipt checks and atomic writes, including empty turns. */
  readonly projectionChangesCapability?: 'atomic-turn-receipts-v1' | undefined;
  /** Native loaders may defer fresh receipt checks to the commit CAS. */
  readonly sourceCommitSnapshotCapability?: 'revision-cas-v1' | undefined;
  /** Set snapshots must observe target presence and routing membership at one coherent read point. */
  readonly joinMembershipCapability?: 'set-v1' | undefined;
  /** Native set snapshots can derive the target set from memberships and precomputed event targets. */
  readonly joinedSourceCommitSnapshotCapability?: 'membership-targets-v1' | undefined;
  readonly joinSeedCapability?: 'atomic-join-seed-v1' | undefined;
  loadProjectionSourceCommitSnapshot(
    request: LoadProjectionSourceCommitSnapshotRequest
  ): Promise<ProjectionSourceCommitSnapshot<TState>>;
  /**
   * Witnessed mode requires the exact original snapshot; omission must never select raw commit behavior.
   *
   * Inputs are borrowed until the promise settles, not a call-time snapshot.
   * Callers (including coordinator wrappers) must not mutate the request, supplied snapshot or
   * reachable values in flight. Stores consume them read-only and may take ownership of finalized
   * values for durable storage.
   *
   * Native stores expect own enumerable data fields for the optional `joinSeedVersion`,
   * `additionalWrites` and `joinMembershipFences` envelope fields. Transparent proxies can
   * forward unversioned requests, but their inspection can execute traps.
   */
  commitProjectionSourceCommit(
    request: CommitProjectionSourceCommitRequest<TState>,
    snapshot?: ProjectionSourceCommitSnapshot<TState>
  ): Promise<CommitProjectionSourceCommitResult>;
}

export function validateCommitProjectionSourceCommitRelationships<TState>(
  request: CommitProjectionSourceCommitRequest<TState>
): string | null {
  const allowed = ['version', 'mode', 'projectionName', 'projectionGeneration', 'commit', 'finalDocuments', 'stagedLinks',
    'progress', 'additionalWrites', 'validateStateChanges', 'joinMembershipFences', 'absentCandidateDocumentIds',
    'joinedCommitReadId', 'joinSeedVersion'];
  if (Object.keys(request).some((key) => !allowed.includes(key))) return 'unsupported source commit request fields';
  if (request.mode !== 'atomic-all' && request.mode !== 'atomic-all-joined-witnessed') return 'unsupported source commit mode';
  if (request.mode === 'atomic-all-joined-witnessed') {
    if (request.joinMembershipFences === undefined) return 'Witnessed commits require set-v1 membership fences.';
    if (!isCanonicalProjectionUuid(request.joinedCommitReadId)) return 'Witnessed commits require an original read identity.';
  } else if (request.joinedCommitReadId !== undefined) return 'Read identity requires witnessed commit mode.';
  if (request.validateStateChanges !== undefined && request.validateStateChanges !== true) return 'invalid state validation flag';
  if (request.joinSeedVersion !== undefined && (request.joinSeedVersion !== 1 || !request.joinMembershipFences
    || request.progress.strategy !== 'own_record')) return 'Join initialization requires own_record and membership fences.';
  if (request.joinMembershipFences !== undefined) {
    if (request.stagedLinks.length || request.progress.strategy === 'in_document') return 'Join membership sets cannot use scalar links or in_document.';
    try {
      assertJoinIdentifier(request.projectionName);
      assertJoinIdentifier(request.projectionGeneration);
      for (const document of request.finalDocuments) assertJoinIdentifier(document.targetDocumentId);
    } catch (error) {
      return error instanceof Error ? error.message : 'Invalid joined identifier.';
    }
    const invalid = validateJoinMembershipFences(request.joinMembershipFences, request, request.joinSeedVersion === 1);
    if (invalid) return invalid;
  }
  const malformedAppend = validateCandidateAbsences(request) ?? validateProjectionChangesAppend(request);
  if (malformedAppend) return malformedAppend;
  if (request.progress.strategy === 'own_record' && request.progress.source.baselineSequence !== undefined) {
    const source = request.progress.source;
    const baseline = source.baselineSequence;
    if (source.expectedSequence !== null || baseline === undefined || !Number.isSafeInteger(baseline)
      || baseline < -1 || baseline >= source.finalSequence) {
      return 'own-record accepted baseline must be seeded with the first post-cutover source turn';
    }
  }
  if (request.progress.strategy !== 'in_document') return null;
  const documentIds = request.finalDocuments.map((document) => document.targetDocumentId);
  const progressIds = request.progress.targets.map((target) => target.targetDocumentId);
  const documentSet = new Set(documentIds);
  const progressSet = new Set(progressIds);
  if (documentSet.size !== documentIds.length) return 'in-document request contains duplicate final document targets';
  if (progressSet.size !== progressIds.length) return 'in-document request contains duplicate progress targets';
  if (documentSet.size !== progressSet.size) return 'in-document progress targets must exactly match final document targets';
  for (const targetId of documentSet) {
    if (!progressSet.has(targetId)) return 'in-document progress targets must exactly match final document targets';
  }
  return null;
}

function validateCandidateAbsences(request: CommitProjectionSourceCommitRequest): string | null {
  const ids = request.absentCandidateDocumentIds;
  if (ids === undefined) return null;
  if (!request.joinMembershipFences || !Array.isArray(ids) || !ids.length) return 'Invalid joined candidate absence fences.';
  const seen = new Set(request.finalDocuments.map(({ targetDocumentId }) => targetDocumentId));
  const budget = new JoinTurnBudget();
  try {
    budget.assertEntriesAvailable(ids.length);
    for (const id of ids) {
      budget.add(id);
      if (seen.has(id)) return 'Duplicate or written joined candidate absence fence.';
      seen.add(id);
    }
  } catch (error) {
    return error instanceof Error ? error.message : 'Invalid joined candidate absence fence.';
  }
  return null;
}

export interface ProjectionSourceCommitSnapshotTarget<TState = unknown> {
  targetDocumentId: string;
  revision: number | null;
  state: TState | null;
  sourceProgress: Readonly<Record<ProjectionUuidBase64Url22, number>>;
  legacyOriginal?: ProjectionLegacyDocumentOriginal<TState>;
}

export interface ProjectionSourceCommitSnapshotLink {
  aggregateType: string;
  aggregateId: string;
  targetDocumentId: string | null;
  revision: number | null;
}

export interface LoadProjectionSourceCommitSnapshotRequest {
  projectionName: string;
  projectionGeneration: string;
  targetDocumentIds: readonly string[];
  links: readonly { aggregateType: string; aggregateId: string }[];
  joinMembership?: 'set-v1';
  joinSeedVersion?: 1;
  progressStrategy: ProjectionSourceCommitProgress['strategy'];
  sourceId?: string;
  /** Canonical receipt lookup for reliable dedupe strategies, independent of scalar progress. */
  changeIdentity?: ProjectionChangesSourceIdentity;
  /** Only set when the store advertises revision-cas-v1. Exact replays still require receipt verification. */
  prepareSourceCommit?: boolean;
  /** With membership-targets-v1 and set-v1: derive targets from these IDs and every requested membership row. */
  joinedTargetDiscovery?: { eventTargetDocumentIds: readonly string[]; commitSequence: number };
}

export interface ProjectionSourceCommitSnapshot<TState = unknown> {
  targets: readonly ProjectionSourceCommitSnapshotTarget<TState>[];
  links: readonly ProjectionSourceCommitSnapshotLink[];
  joinMemberships?: readonly ProjectionJoinMembership[];
  /** The originating adapter participates in atomic candidate absence fencing, including on fallback commits. */
  joinCandidateAbsenceCapability?: 'atomic-absence-v1';
  /** The store enforces that atomic-all-joined-witnessed commits are bound to their exact originating read. */
  joinedCommitEvidenceCapability?: 'read-bound-original-v2';
  /** A new opaque identity for each successful set snapshot, even for repeated reads of the same turn. */
  readonly joinedCommitReadId?: string;
  ownRecordSequence: number | null;
  changeReceipt?: ProjectionChangesReceiptStatus;
  /** Native prepared observation whose complete write set can be fenced by this store. */
  joinSeedReadSet?: 'revision-cas-v1';
}
