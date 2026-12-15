import type { ProjectionGreenfieldTarget } from '@redemeine/projection-runtime-core';
import { createOwnedGreenfieldCapture } from '../../projection-runtime-core/src/contracts/projectionChangeCapture';
import { createHostedMongoGreenfieldStore } from '../../projection-runtime-store-mongodb/src/MongoGreenfieldProjectionStore';
import type { MongoGreenfieldProjectionStoreOptions } from '../../projection-runtime-store-mongodb/src/greenfield/namespaces';
import {
  composeGreenfieldDispatch, type GreenfieldProjectionCommitCoordinatorOptions
} from '../../projection-worker-core/src/createGreenfieldProjectionCommitCoordinator';

/** The hosted service owns its fresh namespaces and never publishes snapshots or plans. */
export function composeOwnedGreenfieldMongo<const TStates extends readonly unknown[]>(
  options: MongoGreenfieldProjectionStoreOptions, definitions: GreenfieldProjectionCommitCoordinatorOptions<TStates>['definitions'], definitionWidth: 1 | 2 = 1
) {
  const decoded = new WeakSet<ProjectionGreenfieldTarget>();
  const store = createHostedMongoGreenfieldStore(options, (target) => decoded.add(target));
  const coordinator = composeGreenfieldDispatch({ definitions, store, definitionWidth }, (target) => {
    if (decoded.delete(target) && target.state && typeof target.state === 'object') {
      return createOwnedGreenfieldCapture(target.state);
    }
    return undefined;
  });
  return { store, coordinator };
}
