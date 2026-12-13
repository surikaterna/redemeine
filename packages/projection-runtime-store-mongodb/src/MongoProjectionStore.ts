import type {
  CommitProjectionSourceCommitRequest,
  LoadProjectionSourceCommitSnapshotRequest,
  ProjectionSourceCommitSnapshot
} from '@redemeine/projection-runtime-core';
import type { Checkpoint, IProjectionStore, ProjectionStoreCommitAtomicManyRequest } from './contracts';
import { MongoSourceCommitEngine } from './MongoSourceCommitEngine';
import { commitAtomicMany } from './store/commitAtomicMany';
import { buildDocumentWriteOperation } from './store/documentWriteOperationBuilder';
import { persistCommitAtomicWithBulkWrite } from './store/persistCommitAtomicWithBulkWrite';
import { mongoProjectionTransactions, type TransactionExecutor } from './store/transactionExecutor';
import type { MongoProjectionStoreOptions, MongoPatchPlanMode } from './types';

/** Direct, scalar-link and legacy projection storage. Use the closed port for set-v1. */
export class MongoProjectionStore<TState = unknown> implements IProjectionStore<TState> {
  readonly #source: MongoSourceCommitEngine<TState>;
  readonly #execute: TransactionExecutor;
  readonly #now: () => string;
  readonly #patchPlanCache = new Map<string, { mode: MongoPatchPlanMode; fallbackReason?: string }>();

  constructor(private readonly options: MongoProjectionStoreOptions<TState>) {
    if ('joinMembershipCollection' in options) {
      throw new Error('Use createMongoJoinedSourceCommitStore for set-v1 joined storage.');
    }
    this.#source = new MongoSourceCommitEngine(options);
    this.#execute = mongoProjectionTransactions(options);
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  get projectionChangesCapability() { return this.#source.projectionChangesCapability; }
  readonly sourceCommitSnapshotCapability = 'revision-cas-v1' as const;

  initializeProjectionSourceCommitStore() {
    return this.#source.initializeProjectionSourceCommitStore();
  }

  loadProjectionSourceCommitSnapshot(request: LoadProjectionSourceCommitSnapshotRequest) {
    return this.#source.loadProjectionSourceCommitSnapshot(request);
  }

  commitProjectionSourceCommit(request: CommitProjectionSourceCommitRequest<TState>, snapshot?: ProjectionSourceCommitSnapshot<TState>) {
    return this.#source.commitProjectionSourceCommit(request, snapshot);
  }

  async load(documentId: string): Promise<TState | null> {
    const row = await this.options.collection.findOne({ _id: documentId });
    return row ? row.state : null;
  }

  async save(documentId: string, state: TState, checkpoint: Checkpoint): Promise<void> {
    await this.options.collection.updateOne({ _id: documentId }, { $set: { state, checkpoint, updatedAt: this.#now() } }, { upsert: true });
  }

  async delete(documentId: string): Promise<void> {
    await this.options.collection.deleteOne({ _id: documentId });
  }

  async commitAtomic(write: {
    documents: Array<{ documentId: string; state: TState; checkpoint: Checkpoint }>;
    links: Array<{ aggregateType: string; aggregateId: string; targetDocId: string }>;
    cursorKey: string;
    cursor: Checkpoint;
    dedupe: { upserts: Array<{ key: string; checkpoint: Checkpoint }> };
  }): Promise<void> {
    await this.#execute((session) => persistCommitAtomicWithBulkWrite(write, session, this.options, this.#now));
  }

  commitAtomicMany(request: ProjectionStoreCommitAtomicManyRequest<TState>) {
    const { collection, dedupeCollection, patchPlanTelemetry, patchPlanCacheMaxEntries = 512 } = this.options;
    return commitAtomicMany({
      execute: this.#execute, request, collection, dedupeCollection, now: this.#now,
      buildDocumentWriteOperation: (write) => buildDocumentWriteOperation({
        write, now: this.#now, patchPlanCache: this.#patchPlanCache, patchPlanCacheMaxEntries,
        ...(patchPlanTelemetry !== undefined ? { patchPlanTelemetry } : {})
      })
    });
  }

  async resolveTarget(aggregateType: string, aggregateId: string): Promise<string | null> {
    const row = await this.options.linkCollection.findOne({ _id: `${aggregateType}:${aggregateId}` });
    return row ? row.targetDocId : null;
  }

  async getCheckpoint(key: string): Promise<Checkpoint | null> {
    return (await this.options.collection.findOne({ _id: key }))?.checkpoint ?? null;
  }

  async getDedupeCheckpoint(key: string): Promise<Checkpoint | null> {
    return (await this.options.dedupeCollection.findOne({ _id: key }))?.checkpoint ?? null;
  }
}
