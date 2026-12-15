import { createOwnedGreenfieldCapture } from '../../projection-runtime-core/src/contracts/projectionChangeCapture';
import { createHostedMongoGreenfieldStore } from '../../projection-runtime-store-mongodb/src/MongoGreenfieldProjectionStore';
import type { MongoGreenfieldProjectionStoreOptions } from '../../projection-runtime-store-mongodb/src/greenfield/namespaces';
import type { DecodedObservations } from '../../projection-runtime-store-mongodb/src/greenfield/snapshot';
import {
  composeGreenfieldDispatch,
  type GreenfieldProjectionCommitCoordinatorOptions
} from '../../projection-worker-core/src/createGreenfieldProjectionCommitCoordinator';

/** The hosted service owns its fresh namespaces and never publishes snapshots or plans. */
export function composeOwnedGreenfieldMongo<const TStates extends readonly unknown[]>(
  options: MongoGreenfieldProjectionStoreOptions,
  definitions: GreenfieldProjectionCommitCoordinatorOptions<TStates>['definitions'],
  definitionWidth: 1 | 2 = 1
) {
  const decoded: DecodedObservations = new WeakMap();
  const store = createHostedMongoGreenfieldStore(options, decoded);
  const coordinator = composeGreenfieldDispatch({ definitions, store, definitionWidth }, (snapshot, target) => {
    // Membership discovery can restart reduction. Share only admission, never an attempt's validator or edits.
    if (decoded.get(snapshot)?.has(target) && target.state && typeof target.state === 'object') {
      return createOwnedGreenfieldCapture(target.state);
    }
    return undefined;
  });
  return { store, coordinator };
}
