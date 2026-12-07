import {
  type ProjectionGreenfieldCommitPlan, type ProjectionGreenfieldCommitStore, type ProjectionGreenfieldSnapshot,
  ProjectionGreenfieldSnapshotError, type ProjectionGreenfieldSnapshotRequest, type ProjectionGreenfieldWriteOutcome
} from '@redemeine/projection-runtime-core';
import type { ClientSession, FindOptions } from 'mongodb';
import { GreenfieldCausalEpoch } from './greenfield/causalEpoch';
import { type MongoGreenfieldProjectionStoreOptions, type Namespaces, registerNamespaces } from './greenfield/namespaces';
import { type OwnDecodedTarget, SnapshotRead } from './greenfield/snapshot';
import { type Acknowledgement, acknowledgeTransaction, majority, message, rejectedBody, stageTransaction, type Unresolved, VersionConflict } from './greenfield/transactions';
import { ViewCapacityProofs } from './greenfield/viewCapacity';
import { prepareWrites, writeTransaction } from './greenfield/writes';

export type MongoGreenfieldCommitResolution = Acknowledgement | { readonly status: 'idle' };
const hostedOwners = new WeakMap<MongoGreenfieldProjectionStore, OwnDecodedTarget>();

/** Source-linked by the hosted owner only; never exported from the store package. */
export function createHostedMongoGreenfieldStore(options: MongoGreenfieldProjectionStoreOptions, ownDecodedTarget: OwnDecodedTarget) {
  const store = MongoGreenfieldProjectionStore.forExclusiveSerializedOwner(options);
  hostedOwners.set(store, ownDecodedTarget);
  return store;
}

/**
 * One instance under the exclusive engine owner, with no side writers. The host must preserve
 * fail-stop across client/process loss; constructing a new store does not resolve an old write.
 */
export class MongoGreenfieldProjectionStore implements ProjectionGreenfieldCommitStore {
  private readonly namespace: ReturnType<typeof registerNamespaces>;
  private readonly session: ClientSession;
  private readonly timeoutMS: number;
  private readonly capacity = new ViewCapacityProofs();
  private causalEpoch?: GreenfieldCausalEpoch;
  private active = false;
  private closed = false;
  private pending?: { kind: 'update' | 'commit'; failure: Unresolved };

  /**
   * Only for a host that excludes other writers and serializes whole turns (read,
   * callback, write, and recovery) for the lifetime of the owner, including handoff.
   * Use the ordinary constructor for multi-command snapshot isolation.
   */
  static forExclusiveSerializedOwner(options: MongoGreenfieldProjectionStoreOptions): MongoGreenfieldProjectionStore {
    const { directConnection, loadBalanced, replicaSet } = options.client.options;
    // On a direct connection the driver sends primaryPreferred even for primary reads.
    // Require replica-set discovery so a demoted member cannot serve admission reads.
    if (directConnection || loadBalanced || !replicaSet) {
      throw new Error('Greenfield Mongo requires replica-set discovery: specify replicaSet without directConnection=true or loadBalanced=true.');
    }
    const store = new MongoGreenfieldProjectionStore(options);
    store.causalEpoch = new GreenfieldCausalEpoch(options.client.db(options.database));
    return store;
  }

  constructor(options: MongoGreenfieldProjectionStoreOptions) {
    if (!options.client.options.retryWrites) throw new Error('Greenfield Mongo requires retryWrites on the owner client.');
    if (options.client.options.autoEncryption) throw new Error('Greenfield Mongo does not support automatic BSON encryption.');
    this.timeoutMS = options.timeoutMS ?? 5000;
    if (!Number.isSafeInteger(this.timeoutMS) || this.timeoutMS <= 0) throw new Error('Invalid greenfield Mongo timeout.');
    this.namespace = registerNamespaces(options.client.db(options.database), options);
    // Carry causal time from confirmed writes into later majority/snapshot reads without a probe.
    this.session = options.client.startSession({ causalConsistency: true });
  }

  async loadProjectionSourceCommitSnapshot<T>(request: ProjectionGreenfieldSnapshotRequest,
    callback: (snapshot: ProjectionGreenfieldSnapshot) => Promise<T>): Promise<T> {
    if (this.pending) throw new ProjectionGreenfieldSnapshotError(this.pending.failure.reason);
    this.enter();
    try {
      const ns = this.namespace(request);
      if (ns.directOnly && request.routedMemberships.length) throw new ProjectionGreenfieldSnapshotError('Joined route in direct-only Mongo scope.');
      if (request.progressPlacement !== 'in_document' && request.progressPlacement !== 'own_record') {
        throw new ProjectionGreenfieldSnapshotError('Unknown greenfield Mongo progress placement.');
      }
      return await this.read(ns, request, callback);
    } finally {
      this.active = false;
    }
  }

  async commitProjectionSourceCommit(plan: ProjectionGreenfieldCommitPlan): Promise<ProjectionGreenfieldWriteOutcome> {
    if (this.pending) return { ...this.pending.failure };
    this.enter();
    try {
      return await this.write(plan);
    } finally {
      this.active = false;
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
      if (this.pending.kind === 'update') return { ...this.pending.failure };
      const outcome = await acknowledgeTransaction(this.session, this.timeoutMS);
      if (outcome.status === 'committed') delete this.pending;
      return outcome;
    } finally {
      this.active = false;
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
    this.active = true;
  }

  private async read<T>(ns: Namespaces, request: ProjectionGreenfieldSnapshotRequest,
    callback: (snapshot: ProjectionGreenfieldSnapshot) => Promise<T>): Promise<T> {
    const directPoint = ns.directOnly && request.progressPlacement === 'in_document' && request.targetDocumentIds.length <= 1;
    const spansEngineRows = !ns.directOnly || request.progressPlacement === 'own_record';
    const epoch = spansEngineRows ? this.causalEpoch : undefined;
    if (epoch) await epoch.establish(this.session, ns.engine.collectionName, this.timeoutMS);
    const majorityRead = directPoint || epoch !== undefined;
    const options: FindOptions = {
      session: this.session, timeoutMS: this.timeoutMS, readPreference: 'primary',
      ...(majorityRead && { readConcern: { level: 'majority' } })
    };
    const read = new SnapshotRead(ns, request, options, hostedOwners.get(this));
    const result = majorityRead ? await read.run(callback) : await this.readAtSnapshot(() => read.run(callback));
    this.capacity.confirm(read.observed);
    return result;
  }

  private async readAtSnapshot<T>(body: () => Promise<T>): Promise<T> {
    const result = await stageTransaction(this.session, this.timeoutMS, body);
    const outcome = await acknowledgeTransaction(this.session, this.timeoutMS);
    // This transaction was read-only; a failed commit proof cannot publish any engine mutations.
    if (outcome.status !== 'committed') throw new Error(outcome.reason);
    return result;
  }

  private async write(plan: ProjectionGreenfieldCommitPlan): Promise<ProjectionGreenfieldWriteOutcome> {
    let ns: Namespaces;
    let writes: ReturnType<typeof prepareWrites>;
    try {
      ns = this.namespace(plan);
      writes = prepareWrites(ns, plan, this.capacity);
    } catch (error) {
      return { status: error instanceof VersionConflict ? 'retryable' : 'terminal', reason: message(error, 'Invalid greenfield Mongo commit plan.') };
    }
    if (writes.direct) return this.updateOne(ns.views, writes.updates[0]!);
    try {
      await stageTransaction(this.session, this.timeoutMS, () => writeTransaction(ns, plan, writes, this.session, this.timeoutMS));
    } catch (error) {
      return rejectedBody(error);
    }
    const outcome = await acknowledgeTransaction(this.session, this.timeoutMS);
    if (outcome.status !== 'committed') {
      this.pending = { kind: 'commit', failure: { ...outcome } };
    }
    return outcome;
  }

  private async updateOne(views: Namespaces['views'], prepared: ReturnType<typeof prepareWrites>['updates'][number]) {
    const { filter, update, ...options } = prepared.updateOne;
    try {
      const result = await views.updateOne(filter, update, {
        ...options, session: this.session, readPreference: 'primary', writeConcern: majority, timeoutMS: this.timeoutMS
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
