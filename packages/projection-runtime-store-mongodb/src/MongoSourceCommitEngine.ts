import { randomUUID } from 'node:crypto';
import type {
  CommitProjectionSourceCommitRequest,
  CommitProjectionSourceCommitResult,
  LoadProjectionSourceCommitSnapshotRequest,
  ProjectionSourceCommitSnapshot,
  ProjectionUuidBase64Url22
} from '@redemeine/projection-runtime-core';
import {
  matchNativeProjectionCaptures, prepareProjectionSeedWrite, validateCommitProjectionSourceCommitRelationships
} from '@redemeine/projection-runtime-core';
import { BSON } from 'mongodb';
import { joinedDocumentFence, type JoinedDocumentFence } from './store/sourceCommitCandidateFence';
import { isUnknownSourceCommitOutcome, readSourceCommitChange } from './store/sourceCommitChanges';
import { ensureSourceCommitStoreReady } from './store/sourceCommitReadiness';
import { reconcileSetSourceCommit } from './store/sourceCommitReconciliation';
import { commitMongoV2, snapshotForCommit } from './store/sourceCommitV2';
import { loadMongoSourceSnapshot, matchesSourceSnapshot, readMongoSourceSnapshot, type NativeSourceSnapshot } from './store/sourceCommitSnapshot';
import { mongoProjectionTransactions, type TransactionExecutor } from './store/transactionExecutor';
import type { MongoSourceCommitOptions } from './types';

export class MongoSourceCommitEngine<TState> {
  private sourceCommitReadiness: Promise<void> | undefined;
  private readonly sourceSnapshots = new WeakMap<ProjectionSourceCommitSnapshot<TState>, NativeSourceSnapshot<TState>>();
  private readonly emittedDedupeWarnings = new Set<string>();
  readonly #documentFence: JoinedDocumentFence | undefined;
  readonly #execute: TransactionExecutor;

  constructor(private readonly options: MongoSourceCommitOptions<TState>) {
    this.#documentFence = joinedDocumentFence(options);
    this.#execute = mongoProjectionTransactions(options);
  }

  get projectionChangesCapability(): 'atomic-turn-receipts-v1' | undefined {
    return this.options.changeCollection ? 'atomic-turn-receipts-v1' : undefined;
  }

  readonly sourceCommitSnapshotCapability = 'revision-cas-v1' as const;

  get joinMembershipCapability(): 'set-v1' | undefined {
    return this.options.joinMembershipCollection && this.options.collection.find && this.#documentFence ? 'set-v1' : undefined;
  }

  get joinedSourceCommitSnapshotCapability(): 'membership-targets-v1' | undefined {
    return this.joinMembershipCapability ? 'membership-targets-v1' : undefined;
  }

  get joinSeedCapability(): 'atomic-join-seed-v1' | undefined {
    return this.joinMembershipCapability ? 'atomic-join-seed-v1' : undefined;
  }

  async loadProjectionSourceCommitSnapshot(request: LoadProjectionSourceCommitSnapshotRequest): Promise<ProjectionSourceCommitSnapshot<TState>> {
    if (request.joinMembership && !this.joinMembershipCapability) throw new Error('Join membership sets are not configured.');
    if (request.joinSeedVersion !== undefined && (request.joinSeedVersion !== 1 || !request.joinMembership || !this.joinSeedCapability)) {
      throw new Error('Join initialization is not configured.');
    }
    await this.initializeProjectionSourceCommitStore();
    return loadMongoSourceSnapshot(request, this.options, () => this.#execute, this.sourceSnapshots);
  }

  async initializeProjectionSourceCommitStore(): Promise<void> {
    this.sourceCommitReadiness ??= ensureSourceCommitStoreReady(this.options, this.#execute, this.#documentFence);
    return this.sourceCommitReadiness;
  }

  async commitProjectionSourceCommit(
    request: CommitProjectionSourceCommitRequest<TState>, snapshot?: ProjectionSourceCommitSnapshot<TState>
  ): Promise<CommitProjectionSourceCommitResult> {
    const prepared = prepareProjectionSeedWrite(request);
    if (typeof prepared === 'string') return { version: 1, status: 'rejected', category: 'terminal', retryable: false, reason: prepared };
    request = prepared;
    const malformed = validateCommitProjectionSourceCommitRelationships(request)
      ?? (request.joinMembershipFences && !this.joinMembershipCapability ? 'Join membership sets are not configured.' : null)
      ?? (request.additionalWrites && !this.options.changeCollection ? 'projection_changes collection is not configured' : null);
    if (malformed) return { version: 1, status: 'rejected', category: 'terminal', retryable: false, reason: malformed };
    const candidate = snapshot && this.sourceSnapshots.get(snapshot);
    const original = candidate && matchesSourceSnapshot(request, candidate);
    if (!original && (request.mode === 'atomic-all-joined-witnessed' || snapshot?.joinedCommitEvidenceCapability)) {
      return { version: 1, status: 'rejected', category: 'terminal', retryable: false, reason: 'Joined commit requires the original snapshot from this store.' };
    }
    const writeId = randomUUID();
    try {
      await this.initializeProjectionSourceCommitStore();
      const observed = snapshot && original
        ? { loaded: candidate, captures: candidate.captureEligible ? matchNativeProjectionCaptures(request, candidate.snapshot, snapshot) : undefined }
        : undefined;
      const result = await commitMongoV2(request, this.options, this.#execute, writeId, observed, snapshot !== undefined, this.#documentFence);
      if (result.status === 'committed' && !result.replayed) {
        try {
          await this.reportDedupeWarnings(request);
        } catch {
          // Measurement and telemetry are both best effort after durable commit.
        }
      }
      return result;
    } catch (error) {
      if (!isUnknownSourceCommitOutcome(error)) throw error;
      return this.reconcileUnknownCommit(request, writeId);
    }
  }

  private async reconcileUnknownCommit(
    request: CommitProjectionSourceCommitRequest<TState>, writeId: string
  ): Promise<CommitProjectionSourceCommitResult> {
    if (request.joinMembershipFences) return this.reconcileUnknownSetCommit(request, writeId);
    if (request.additionalWrites) {
      const applicationId = request.progress.strategy === 'none' ? writeId : undefined;
      const receipt = await readSourceCommitChange(request, this.options.changeCollection, { applicationId, recoveringWriteId: writeId });
      this.reportReconciliation(request, receipt?.status === 'committed' ? 'committed' : 'ambiguous');
      if (receipt && (applicationId === undefined || receipt.status === 'committed')) return receipt;
      return { version: 1, status: 'rejected', category: 'transient', retryable: true, reason: 'ambiguous transaction outcome' };
    }
    if (request.progress.strategy === 'none') {
      this.reportReconciliation(request, 'ambiguous');
      return { version: 1, status: 'rejected', category: 'transient', retryable: true, reason: 'ambiguous transaction outcome' };
    }
    const snapshot = await this.loadProjectionSourceCommitSnapshot({
      projectionName: request.projectionName,
      projectionGeneration: request.projectionGeneration,
      targetDocumentIds: request.finalDocuments.map((entry) => entry.targetDocumentId),
      links: request.stagedLinks.map(({ aggregateType, aggregateId }) => ({ aggregateType, aggregateId })),
      progressStrategy: request.progress.strategy,
      ...(request.progress.strategy === 'own_record' ? { sourceId: request.progress.source.sourceId } : {})
    });
    if (!this.reconciliationSnapshotMatches(request, snapshot)) {
      this.reportReconciliation(request, 'ambiguous');
      return { version: 1, status: 'rejected', category: 'transient', retryable: true, reason: 'ambiguous transaction outcome' };
    }
    const documentRevisions = Object.fromEntries(request.finalDocuments.map((entry) => [entry.targetDocumentId, (entry.expectedRevision ?? 0) + 1]));
    const linkRevisions = Object.fromEntries(
      request.stagedLinks.map((entry) => [`${entry.aggregateType}:${entry.aggregateId}`, (entry.expectedRevision ?? 0) + 1])
    );
    this.reportReconciliation(request, 'committed');
    return { version: 1, status: 'committed', commitSequence: request.commit.commitSequence, documentRevisions, linkRevisions, progress: request.progress };
  }

  private async reconcileUnknownSetCommit(request: CommitProjectionSourceCommitRequest<TState>,
    writeId: string): Promise<CommitProjectionSourceCommitResult> {
    let result: CommitProjectionSourceCommitResult | undefined;
    try {
      if (request.additionalWrites) {
        const applicationId = request.progress.strategy === 'none' ? writeId : undefined;
        result = await readSourceCommitChange(request, this.options.changeCollection, { applicationId, recoveringWriteId: writeId });
      } else if (request.progress.strategy === 'own_record') {
        // A set turn's own progress, membership and document witnesses must be observed together.
        const loaded = await this.#execute((session) =>
          readMongoSourceSnapshot(snapshotForCommit(request), this.options, session));
        result = reconcileSetSourceCommit(request, writeId, loaded);
      }
    } catch {
      // A failed proof read cannot turn an unknown commit into an acknowledgement.
    }
    this.reportReconciliation(request, result?.status === 'committed' ? 'committed' : 'ambiguous');
    return result ?? { version: 1, status: 'rejected', category: 'transient', retryable: true, reason: 'ambiguous transaction outcome' };
  }

  private reconciliationSnapshotMatches(request: CommitProjectionSourceCommitRequest<TState>, snapshot: ProjectionSourceCommitSnapshot<TState>): boolean {
    if (request.progress.strategy === 'none') return false;
    const markersMatch =
      request.progress.strategy === 'own_record'
        ? snapshot.ownRecordSequence === request.progress.source.finalSequence
        : request.progress.targets.every((target) => {
            const actual = snapshot.targets.find((entry) => entry.targetDocumentId === target.targetDocumentId);
            const progress = actual?.sourceProgress ?? {};
            const keys = Object.keys(progress);
            return (
              keys.length === Object.keys(target.final).length &&
              keys.every((key) => progress[key as ProjectionUuidBase64Url22] === target.final[key as ProjectionUuidBase64Url22])
            );
          });
    const documentsMatch = request.finalDocuments.every((expected) => {
      const actual = snapshot.targets.find((entry) => entry.targetDocumentId === expected.targetDocumentId);
      return actual?.revision === (expected.expectedRevision ?? 0) + 1;
    });
    const linksMatch = request.stagedLinks.every((expected, index) => snapshot.links[index]?.revision === (expected.expectedRevision ?? 0) + 1);
    return markersMatch && documentsMatch && linksMatch;
  }

  private reportReconciliation(request: CommitProjectionSourceCommitRequest<TState>, outcome: 'committed' | 'ambiguous'): void {
    try {
      this.options.onSourceCommitReconciliation?.({ strategy: request.progress.strategy, outcome });
    } catch {
      // Outcome telemetry cannot alter reconciliation.
    }
  }

  private async reportDedupeWarnings(request: CommitProjectionSourceCommitRequest<TState>): Promise<void> {
    if (request.progress.strategy !== 'in_document' || !request.progress.warnings || !this.options.onDedupeWarning) return;
    for (const target of request.progress.targets) {
      const sourceCount = Object.keys(target.final).length;
      this.emitWarning(request, target.targetDocumentId, 'source_count', sourceCount, request.progress.warnings.warnAtSourceCount);
      if (request.progress.warnings.warnAtMetadataBytes !== undefined) {
        const row = await this.options.collection.findOne({ _id: target.targetDocumentId });
        if (row) this.emitWarning(request, target.targetDocumentId, 'metadata_bytes', BSON.calculateObjectSize(row),
          request.progress.warnings.warnAtMetadataBytes);
      }
    }
  }

  private emitWarning(
    request: CommitProjectionSourceCommitRequest<TState>,
    targetDocumentId: string,
    kind: 'source_count' | 'metadata_bytes',
    observed: number,
    threshold: number | undefined
  ): void {
    if (threshold === undefined || observed <= threshold) return;
    const key = `${request.projectionName}:${request.projectionGeneration}:${targetDocumentId}:${kind}`;
    if (this.emittedDedupeWarnings.has(key)) return;
    this.emittedDedupeWarnings.add(key);
    try {
      this.options.onDedupeWarning?.({
        projectionName: request.projectionName,
        projectionGeneration: request.projectionGeneration,
        targetDocumentId,
        kind,
        observed,
        threshold
      });
    } catch {
      // Telemetry must never alter a committed projection result.
    }
  }
}
