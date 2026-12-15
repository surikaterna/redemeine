import {
  type ProjectionGreenfieldCommitPlan,
  type ProjectionGreenfieldCommitStore,
  type ProjectionGreenfieldSnapshot,
  ProjectionGreenfieldSnapshotError,
  type ProjectionGreenfieldSnapshotRequest,
  type ProjectionGreenfieldWriteOutcome
} from '@redemeine/projection-runtime-core';
import type { ClientSession, FindOptions, Timestamp } from 'mongodb';
import type { JoinedCausalEpoch } from './causalEpoch';
import { type Namespaces, type registerNamespaces } from './namespaces';
import { type DecodedObservations, SnapshotRead } from './snapshot';
import {
  type Acknowledgement,
  acknowledgeTransaction,
  majority,
  message,
  rejectedBody,
  stageTransaction,
  type Unresolved,
  VersionConflict
} from './transactions';
import { ViewObservations } from './viewObservation';
import { prepareWrites, writeTransaction } from './writes';

export type MongoGreenfieldCommitResolution = Acknowledgement | { readonly status: 'idle' };

export interface ExecutionOwner {
  failure(): Unresolved | undefined;
  operationTime?: Timestamp;
  decodedObservations?: DecodedObservations;
  joinedEpoch?: JoinedCausalEpoch;
}

export class ExecutionContext implements ProjectionGreenfieldCommitStore {
  readonly joinSeedCapability = 'atomic-v1';
  private readonly observations = new ViewObservations();
  active = false;
  private closed = false;
  pending?: { kind: 'update' | 'commit' | 'unknown'; failure: Unresolved };

  constructor(
    private readonly session: ClientSession,
    private readonly timeoutMS: number,
    private readonly namespace: ReturnType<typeof registerNamespaces>,
    private readonly owner: ExecutionOwner
  ) {}

  async loadProjectionSourceCommitSnapshot<T>(
    request: ProjectionGreenfieldSnapshotRequest,
    callback: (snapshot: ProjectionGreenfieldSnapshot) => Promise<T>
  ): Promise<T> {
    const failure = this.owner.failure();
    if (failure) throw new ProjectionGreenfieldSnapshotError(failure.reason);
    this.enter();
    try {
      const ns = this.namespace(request);
      if (ns.directOnly && request.routedMemberships.length) throw new ProjectionGreenfieldSnapshotError('Joined route in direct-only Mongo scope.');
      if (request.progressPlacement !== 'in_document' && request.progressPlacement !== 'own_record') {
        throw new ProjectionGreenfieldSnapshotError('Unknown greenfield Mongo progress placement.');
      }
      const directPoint = ns.directOnly && request.progressPlacement === 'in_document' && request.targetDocumentIds.length <= 1;
      const epoch = ns.directOnly && request.progressPlacement === 'in_document' ? undefined : this.owner.joinedEpoch;
      if (epoch) await epoch.establish(this.session, ns.engine.collectionName, this.timeoutMS);
      const options: FindOptions = { session: this.session, timeoutMS: this.timeoutMS, readPreference: 'primary' };
      if (directPoint || epoch) {
        const read = new SnapshotRead(ns, request, { ...options, readConcern: { level: 'majority' } }, this.owner.decodedObservations);
        const result = await read.run(callback);
        this.observations.confirm(read.observed);
        return result;
      }
      const read = new SnapshotRead(ns, request, options, this.owner.decodedObservations);
      const result = await stageTransaction(this.session, this.timeoutMS, () => read.run(callback));
      const outcome = await acknowledgeTransaction(this.session, this.timeoutMS);
      // This transaction was read-only; a failed commit proof cannot publish any engine mutations.
      if (outcome.status !== 'committed') throw new Error(outcome.reason);
      this.observations.confirm(read.observed);
      return result;
    } finally {
      this.leave();
    }
  }

  async commitProjectionSourceCommit(plan: ProjectionGreenfieldCommitPlan): Promise<ProjectionGreenfieldWriteOutcome> {
    const failure = this.owner.failure();
    if (failure) return { ...failure };
    this.enter();
    try {
      return await this.write(plan);
    } catch (error) {
      const failure: Unresolved = { status: 'unresolved', reason: message(error, 'Unexpected Mongo write failure.') };
      this.pending = { kind: 'unknown', failure };
      return { ...failure };
    } finally {
      this.leave();
    }
  }

  /**
   * Retry only the original transaction commit, if its session is still available.
   * A direct update's retry identity is only available to the driver during updateOne; after
   * exhaustion this store cannot resolve it. A new plan/client/read is not resolution.
   */
  async resolvePendingCommit(): Promise<MongoGreenfieldCommitResolution> {
    this.enter();
    try {
      if (!this.pending) return { status: 'idle' };
      if (this.pending.kind !== 'commit') return { ...this.pending.failure };
      const outcome = await acknowledgeTransaction(this.session, this.timeoutMS);
      if (outcome.status === 'committed') delete this.pending;
      else this.pending.failure = { ...outcome };
      return outcome;
    } finally {
      this.leave();
    }
  }

  /** End the session only at host shutdown after admission closes and certainty is established. */
  async close(): Promise<void> {
    if (this.pending) throw new Error('Cannot close a greenfield Mongo store with an unresolved mutation.');
    this.enter();
    this.closed = true;
    await this.session.endSession();
  }

  private enter(): void {
    if (this.active || this.closed) throw new Error('Greenfield Mongo store is busy or closed.');
    if (this.owner.operationTime) this.session.advanceOperationTime(this.owner.operationTime);
    this.active = true;
  }

  private leave() {
    // Transfer only completed operations; never touch a sibling's active session.
    const time = this.session.operationTime;
    if (time && (!this.owner.operationTime || time.greaterThan(this.owner.operationTime))) this.owner.operationTime = time;
    this.active = false;
  }

  private async write(plan: ProjectionGreenfieldCommitPlan): Promise<ProjectionGreenfieldWriteOutcome> {
    let ns: Namespaces;
    let writes: ReturnType<typeof prepareWrites>;
    try {
      ns = this.namespace(plan);
      writes = prepareWrites(ns, plan, this.observations);
    } catch (error) {
      return { status: error instanceof VersionConflict ? 'retryable' : 'terminal', reason: message(error, 'Invalid greenfield Mongo commit plan.') };
    }
    if (writes.direct) return this.updateOne(ns.views, writes.updates[0]!);
    try {
      await stageTransaction(this.session, this.timeoutMS, () => writeTransaction(ns, plan, writes, this.session, this.timeoutMS));
    } catch (error) {
      return rejectedBody(error);
    }
    return acknowledgeTransaction(this.session, this.timeoutMS, (failure) => {
      this.pending = { kind: 'commit', failure: { ...failure } };
    });
  }

  private async updateOne(views: Namespaces['views'], prepared: ReturnType<typeof prepareWrites>['updates'][number]) {
    const { filter, update, ...options } = prepared.updateOne;
    try {
      const result = await views.updateOne(filter, update, {
        ...options,
        session: this.session,
        readPreference: 'primary',
        writeConcern: majority,
        timeoutMS: this.timeoutMS
      });
      if (result.acknowledged && result.upsertedCount === 0) {
        if (result.matchedCount === 1) return { status: 'committed' } as const;
        if (result.matchedCount === 0) return { status: 'retryable', reason: 'Greenfield Mongo view version conflict.' } as const;
      }
      throw new Error('Greenfield Mongo update did not return a definitive match result.');
    } catch (error) {
      // The driver can retry this statement with its original identity. A new updateOne call
      // would allocate another txnNumber and is not a resolution attempt.
      const failure: Unresolved = { status: 'unresolved', reason: message(error, 'Greenfield Mongo update could not be resolved.') };
      this.pending = { kind: 'update', failure: { ...failure } };
      return failure;
    }
  }
}
