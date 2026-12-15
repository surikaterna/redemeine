import type {
  ProjectionGreenfieldCommitPlan,
  ProjectionGreenfieldCommitStore,
  ProjectionGreenfieldSnapshot,
  ProjectionGreenfieldSnapshotRequest
} from '@redemeine/projection-runtime-core';
import type { MongoClient } from 'mongodb';
import { JoinedCausalEpoch } from './greenfield/causalEpoch';
import { ExecutionContext, type ExecutionOwner, type MongoGreenfieldCommitResolution } from './greenfield/context';
import { type MongoGreenfieldProjectionStoreOptions, registerNamespaces } from './greenfield/namespaces';

import type { DecodedObservations } from './greenfield/snapshot';

export type { MongoGreenfieldCommitResolution };
const hostedOwners = new WeakMap<MongoGreenfieldProjectionStoreOptions, DecodedObservations>();

/** Source-linked by the hosted owner only; never exported from the store package. */
export function createHostedMongoGreenfieldStore(options: MongoGreenfieldProjectionStoreOptions, decodedObservations: DecodedObservations) {
  const hosted = { ...options };
  hostedOwners.set(hosted, decodedObservations);
  return MongoGreenfieldProjectionStore.forExclusiveSerializedOwner(hosted);
}

type ExecutionScope = Pick<ProjectionGreenfieldSnapshotRequest, 'projectionName' | 'projectionGeneration' | 'progressPlacement'>;

/** One owner, up to two exclusive causal sessions. Client/process loss must remain fail-stop. */
export class MongoGreenfieldProjectionStore implements ProjectionGreenfieldCommitStore {
  readonly joinSeedCapability = 'atomic-v1';
  private readonly namespace: ReturnType<typeof registerNamespaces>;
  private readonly client: MongoClient;
  private readonly timeoutMS: number;
  private readonly primary: ExecutionContext;
  private secondary?: ExecutionContext;
  private readonly owner: ExecutionOwner = { failure: () => this.primary.pending?.failure ?? this.secondary?.pending?.failure };
  private closed = false;

  /**
   * Only for a host that excludes other writers and serializes conflicting turns
   * through recovery and handoff. Only a disjoint direct sibling may overlap a join.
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
    store.owner.joinedEpoch = new JoinedCausalEpoch(options.client.db(options.database));
    return store;
  }

  constructor(options: MongoGreenfieldProjectionStoreOptions) {
    if (!options.client.options.retryWrites) throw new Error('Greenfield Mongo requires retryWrites on the owner client.');
    if (options.client.options.autoEncryption) throw new Error('Greenfield Mongo does not support automatic BSON encryption.');
    this.timeoutMS = options.timeoutMS ?? 5000;
    if (!Number.isSafeInteger(this.timeoutMS) || this.timeoutMS <= 0) throw new Error('Invalid greenfield Mongo timeout.');
    this.namespace = registerNamespaces(options.client.db(options.database), options);
    this.client = options.client;
    const decodedObservations = hostedOwners.get(options);
    if (decodedObservations) this.owner.decodedObservations = decodedObservations;
    this.primary = this.context();
  }

  private context() {
    return new ExecutionContext(this.client.startSession({ causalConsistency: true }), this.timeoutMS, this.namespace, this.owner);
  }

  /** Views are exclusive at registration. Even disjoint keys can race implicit collection creation. */
  independentContext(left: ExecutionScope, right: ExecutionScope): ProjectionGreenfieldCommitStore | undefined {
    const a = this.namespace(left);
    const b = this.namespace(right);
    if (a === b || (a.changes && a.changes.collectionName === b.changes?.collectionName)) return undefined;
    const usesEngine = !a.directOnly || left.progressPlacement !== 'in_document';
    if (usesEngine && (!b.directOnly || right.progressPlacement !== 'in_document')) return undefined;
    return this.sibling();
  }

  /** Offline qualification only. The owner must prohibit DDL and reserve disjoint
   * source and target IDs for the entire turn, including retries, on both sessions. */
  async existingDirectContext(scopes: readonly ExecutionScope[]): Promise<ProjectionGreenfieldCommitStore | undefined> {
    this.drained();
    if (!scopes.length || this.owner.failure()) return undefined;
    for (const scope of scopes) {
      const { views, directOnly, changes } = this.namespace(scope);
      if (!directOnly || changes || scope.progressPlacement !== 'in_document') return undefined;
      const options = { timeoutMS: this.timeoutMS, readPreference: 'primary' as const };
      // Cold collections, non-binary equality, capped collections and cross-key
      // constraints cannot be proven independent by document IDs alone.
      try {
        if (Object.keys(await views.options(options)).length) return undefined;
        const indexes = await views.indexes(options);
        if (indexes.length !== 1 || indexes[0]?.name !== '_id_') return undefined;
      } catch {
        return undefined;
      }
    }
    return this.sibling();
  }

  private sibling(): ProjectionGreenfieldCommitStore {
    if (this.closed || this.owner.failure()) throw new Error('Greenfield Mongo owner is closed or unresolved.');
    const context = (this.secondary ??= this.context());
    return {
      joinSeedCapability: context.joinSeedCapability,
      loadProjectionSourceCommitSnapshot: context.loadProjectionSourceCommitSnapshot.bind(context),
      commitProjectionSourceCommit: context.commitProjectionSourceCommit.bind(context)
    };
  }

  /** Synchronous admission fence, also covering a sibling still draining. */
  get unresolved() {
    const failure = this.owner.failure();
    return failure && { ...failure };
  }

  loadProjectionSourceCommitSnapshot<T>(request: ProjectionGreenfieldSnapshotRequest, callback: (snapshot: ProjectionGreenfieldSnapshot) => Promise<T>) {
    return this.primary.loadProjectionSourceCommitSnapshot(request, callback);
  }

  commitProjectionSourceCommit(plan: ProjectionGreenfieldCommitPlan) {
    return this.primary.commitProjectionSourceCommit(plan);
  }

  private drained() {
    const contexts = this.secondary ? [this.primary, this.secondary] : [this.primary];
    if (this.closed || contexts.some((context) => context.active)) throw new Error('Greenfield Mongo store is busy or closed.');
    return contexts;
  }

  /** Resolve every original transaction even if another remains uncertain. Never reissue a direct update. */
  async resolvePendingCommit(): Promise<MongoGreenfieldCommitResolution> {
    const pending = this.drained().filter((context) => context.pending);
    if (!pending.length) return { status: 'idle' };
    const results = await Promise.allSettled(pending.map((context) => context.resolvePendingCommit()));
    const rejected = results.find((result) => result.status === 'rejected');
    if (rejected) throw rejected.reason;
    const failure = this.owner.failure();
    return failure ? { ...failure } : { status: 'committed' };
  }

  async close() {
    const contexts = this.drained();
    if (this.owner.failure()) throw new Error('Cannot close a greenfield Mongo store with an unresolved mutation.');
    this.closed = true;
    await Promise.all(contexts.map((context) => context.close()));
  }
}
