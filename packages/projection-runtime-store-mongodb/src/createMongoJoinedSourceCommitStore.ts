import { bindJoinedSourceCommitStore, type JoinedSourceCommitStorePort } from '@redemeine/projection-runtime-core';
import { MongoSourceCommitEngine } from './MongoSourceCommitEngine';
import type { MongoJoinedSourceCommitStoreOptions } from './types';

export interface MongoJoinedSourceCommitBootstrap<TState> {
  readonly store: JoinedSourceCommitStorePort<TState>;
  initialize(): Promise<void>;
}

function assertDedicatedResources<TState>(options: Omit<MongoJoinedSourceCommitStoreOptions<TState>, 'scope'>): void {
  const resources = [options.collection, options.linkCollection, options.joinMembershipCollection,
    options.dedupeCollection, options.changeCollection].filter((resource) => resource !== undefined);
  const namespaces = resources.flatMap((resource) =>
    'namespace' in resource && typeof resource.namespace === 'string' ? [resource.namespace] : []);
  if (new Set(resources).size !== resources.length || new Set(namespaces).size !== namespaces.length) {
    throw new Error('Joined source commits require dedicated Mongo collections.');
  }
}

/** Bind dedicated Mongo resources at host construction. Pass only `store` to the coordinator. */
export function createMongoJoinedSourceCommitStore<TState>(
  { scope, ...options }: MongoJoinedSourceCommitStoreOptions<TState>
): MongoJoinedSourceCommitBootstrap<TState> {
  assertDedicatedResources(options);
  const engine = new MongoSourceCommitEngine(options);
  if (!engine.joinMembershipCapability) throw new Error('Joined document presence fencing and batched reads are required.');
  return Object.freeze({
    store: bindJoinedSourceCommitStore(scope, engine),
    initialize: () => engine.initializeProjectionSourceCommitStore()
  });
}
