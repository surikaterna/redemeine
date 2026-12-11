import type {
  Checkpoint,
  IProjectionStore,
  ProjectionAtomicWrite,
  CommitProjectionSourceCommitRequest,
  CommitProjectionSourceCommitResult,
  LoadProjectionSourceCommitSnapshotRequest,
  ProjectionChangesRecord,
  ProjectionSourceCommitSnapshot,
  ProjectionStoreAtomicManyResult,
  ProjectionStoreCommitAtomicManyRequest
} from '@redemeine/projection-runtime-core';
import { prepareProjectionSeedWrite, validateCommitProjectionSourceCommitRelationships } from '@redemeine/projection-runtime-core';
import { executeCommitAtomicMany } from './internal/commitAtomicMany';
import { matchesJoinedCommit, observeJoinedCommit, type JoinedCommitEvidence } from './internal/joinedCommitEvidence';
import type { StoredDocument } from './internal/storedDocument';
import {
  collectWarnings,
  commitV2,
  createV2State,
  deleteV2TargetMetadata,
  loadV2Snapshot,
  type ProjectionDedupeWarning
} from './internal/sourceCommitV2';

/**
 * In-memory projection storage for tests and local development.
 * Data is not persisted between process restarts.
 */
export class InMemoryProjectionStore<TState = unknown> implements IProjectionStore<TState> {
  readonly projectionChangesCapability = 'atomic-turn-receipts-v1' as const;
  readonly sourceCommitSnapshotCapability = 'revision-cas-v1' as const;
  readonly joinMembershipCapability = 'set-v1' as const;
  readonly joinSeedCapability = 'atomic-join-seed-v1' as const;
  private documents = new Map<string, StoredDocument<TState>>();
  private links = new Map<string, string>();
  private dedupe = new Map<string, Checkpoint>();
  private v2 = createV2State();
  private readonly emittedWarnings = new Set<string>();
  private readonly joinedEvidence = new WeakMap<ProjectionSourceCommitSnapshot<TState>, JoinedCommitEvidence<TState>>();

  constructor(private readonly options: { onDedupeWarning?: (warning: ProjectionDedupeWarning) => void } = {}) {}

  async load(id: string): Promise<TState | null> {
    const document = this.documents.get(id);
    return document ? document.state : null;
  }

  async save(id: string, state: TState, cursor: Checkpoint): Promise<void> {
    this.documents.set(id, { state, checkpoint: cursor, updatedAt: new Date().toISOString() });
  }

  async commitAtomic(write: ProjectionAtomicWrite<TState>): Promise<void> {
    for (const document of write.documents) {
      this.documents.set(document.documentId, {
        state: document.state,
        checkpoint: document.checkpoint,
        updatedAt: new Date().toISOString()
      });
    }
    this.applyLinks(write.links);
    this.documents.set(write.cursorKey, {
      state: {} as TState,
      checkpoint: write.cursor,
      updatedAt: new Date().toISOString()
    });
    for (const dedupe of write.dedupe.upserts) this.dedupe.set(dedupe.key, dedupe.checkpoint);
  }

  async commitAtomicMany(request: ProjectionStoreCommitAtomicManyRequest<TState>): Promise<ProjectionStoreAtomicManyResult> {
    const execution = executeCommitAtomicMany(request, this.documents, this.dedupe);
    if (execution.committedState) {
      this.documents = execution.committedState.documents;
      this.dedupe = execution.committedState.dedupe;
    }
    return execution.result;
  }

  async loadProjectionSourceCommitSnapshot(
    request: LoadProjectionSourceCommitSnapshotRequest
  ): Promise<ProjectionSourceCommitSnapshot<TState>> {
    if (request.joinSeedVersion !== undefined && (request.joinSeedVersion !== 1 || !request.joinMembership)) {
      throw new Error('Invalid join initialization snapshot request.');
    }
    const snapshot = loadV2Snapshot(request, this.documents, this.v2);
    if (!request.joinMembership) return snapshot;
    const evidence = observeJoinedCommit(request, snapshot, this.documents);
    snapshot.joinedCommitEvidenceCapability = 'read-bound-original-v2';
    Object.defineProperty(snapshot, 'joinedCommitReadId', { value: evidence.readId, enumerable: true });
    this.joinedEvidence.set(snapshot, evidence);
    if (evidence.seedReadSet) snapshot.joinSeedReadSet = 'revision-cas-v1';
    return snapshot;
  }

  async commitProjectionSourceCommit(
    request: CommitProjectionSourceCommitRequest<TState>,
    snapshot?: ProjectionSourceCommitSnapshot<TState>
  ): Promise<CommitProjectionSourceCommitResult> {
    const prepared = prepareProjectionSeedWrite(request);
    if (typeof prepared === 'string') return { version: 1, status: 'rejected', category: 'terminal', retryable: false, reason: prepared };
    request = prepared;
    const malformed = validateCommitProjectionSourceCommitRelationships(request);
    if (malformed) return { version: 1, status: 'rejected', category: 'terminal', retryable: false, reason: malformed };
    const witnessed = request.mode === 'atomic-all-joined-witnessed';
    const original = snapshot ? this.joinedEvidence.get(snapshot) : undefined;
    if (witnessed && (!original || !matchesJoinedCommit(request, original))) {
      return { version: 1, status: 'rejected', category: 'terminal', retryable: false, reason: 'Joined commit requires the original snapshot from this store.' };
    }
    const unchanged = original && (original.seedReadSet
      ? () => [...original.targets].every(([id, document]) => document === this.documents.get(id))
      : witnessed ? () => request.finalDocuments.every(({ targetDocumentId: id }) => original.targets.get(id) === this.documents.get(id))
        : undefined);
    const execution = commitV2(request, this.documents, this.v2, witnessed ? original?.scope.prepareSourceCommit : snapshot !== undefined, unchanged);
    if (!execution.documents || !execution.state) return execution.result;
    this.documents = execution.documents;
    this.v2 = execution.state;
    this.reportWarnings(request);
    return execution.result;
  }

  async resolveTarget(aggregateType: string, aggregateId: string): Promise<string | null> {
    return this.links.get(`${aggregateType}:${aggregateId}`) ?? null;
  }

  async exists(id: string): Promise<boolean> {
    return this.documents.has(id);
  }

  async delete(id: string): Promise<void> {
    this.documents.delete(id);
    deleteV2TargetMetadata(this.v2, id);
  }

  async getCheckpoint(id: string): Promise<Checkpoint | null> {
    return this.documents.get(id)?.checkpoint ?? null;
  }

  async getDedupeCheckpoint(key: string): Promise<Checkpoint | null> {
    return this.dedupe.get(key) ?? null;
  }

  clear(): void {
    this.documents.clear();
    this.links.clear();
    this.dedupe.clear();
    this.v2 = createV2State();
    this.emittedWarnings.clear();
  }

  getAll(): Map<string, StoredDocument<TState>> {
    return new Map(this.documents);
  }

  /** Diagnostic snapshot for local tests; not a feed delivery API. */
  getProjectionChanges(): readonly ProjectionChangesRecord[] {
    return [...this.v2.changes.values()].flatMap((result) => structuredClone(result.additionalWrites ?? []));
  }

  private applyLinks(links: ProjectionAtomicWrite<TState>['links']): void {
    for (const link of links) {
      const key = `${link.aggregateType}:${link.aggregateId}`;
      if (link.op === 'remove') {
        if (this.links.get(key) === link.targetDocId) this.links.delete(key);
      } else if (!this.links.has(key)) {
        this.links.set(key, link.targetDocId);
      }
    }
  }

  private reportWarnings(request: CommitProjectionSourceCommitRequest<TState>): void {
    for (const warning of collectWarnings(request)) {
      const key = `${warning.projectionName}:${warning.projectionGeneration}:${warning.targetDocumentId}:${warning.kind}`;
      if (this.emittedWarnings.has(key)) continue;
      this.emittedWarnings.add(key);
      try {
        this.options.onDedupeWarning?.(warning);
      } catch {
        // Telemetry must never alter a committed projection result.
      }
    }
  }
}
