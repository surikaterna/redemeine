/// <reference types="node" />
import { createProjection } from '@redemeine/projection';
import type {
  CommitProjectionSourceCommitRequest,
  ProjectionSourceCommitSnapshot,
  ProjectionSourceCommitStorePort,
  WitnessedJoinedSourceCommitRequest
} from '@redemeine/projection-runtime-core';
import { createInMemoryJoinedSourceCommitStore } from '@redemeine/projection-runtime-store-inmemory';
import {
  createMongoJoinedSourceCommitStore,
  MongoProjectionStore,
  type MongoJoinedSourceCommitStoreOptions
} from '@redemeine/projection-runtime-store-mongodb';
import type { ApprovedJoinedSetInventory } from '@redemeine/projection-transport';
import type { GreenfieldProjectionServiceOptions } from '@redemeine/projection-transport/greenfield';
import { createProjectionCommitCoordinator, type ProjectionCommitCoordinatorOptions } from '@redemeine/projection-worker-core';

type View = { count: number };
const greenfieldDefinition = createProjection('greenfield-views', () => ({ count: 0 }))
  .from({ aggregateType: 'source', pure: { eventProjectors: {} } }, {})
  .deduplication({ strategy: 'in_document' })
  .build();
const serviceRegistration: GreenfieldProjectionServiceOptions<[View]>['definitions'][0] = {
  generation: 'v1',
  viewCollection: 'greenfield',
  definition: greenfieldDefinition
};
void serviceRegistration;

declare const mongoOptions: MongoJoinedSourceCommitStoreOptions<View>;
declare const base: Omit<MongoJoinedSourceCommitStoreOptions<View>, 'scope' | 'joinMembershipCollection'>;
const { store: mongo, initialize } = createMongoJoinedSourceCommitStore(mongoOptions);
const { store: memory, readChanges } = createInMemoryJoinedSourceCommitStore<View>(mongoOptions.scope);
const ports: ProjectionSourceCommitStorePort<View>[] = [mongo, memory];
const legacy = new MongoProjectionStore(base);
void [ports, initialize, readChanges, legacy.save, createProjection];

// @ts-expect-error The old constructor cannot be used with joined resources.
new MongoProjectionStore(mongoOptions);
// @ts-expect-error The new factory requires an explicit bound scope and membership resource.
createMongoJoinedSourceCommitStore(base);
// @ts-expect-error No blind upsert capability.
mongo.save;
// @ts-expect-error No blind delete capability.
memory.delete;
// @ts-expect-error No legacy writes or checkpoint setter.
mongo.commitAtomic;
// @ts-expect-error No patch-batch writer.
memory.commitAtomicMany;
// @ts-expect-error Readiness is given to the host separately.
mongo.initializeProjectionSourceCommitStore;
// @ts-expect-error No raw resource access.
mongo.mongoClient;
// @ts-expect-error No generic dispatch on the engine.
mongo.options;
// @ts-expect-error No direct state or read-only diagnostics can expose mutable owned state.
memory.getAll;
// @ts-expect-error No legacy checkpoint access.
memory.getCheckpoint;
// @ts-expect-error No set-v1 inventory import.
const imported: ApprovedJoinedSetInventory['expectedSets'] = [{ aggregateType: 'Order', aggregateId: 'live', targetDocumentIds: ['A'] }];
void imported;
declare const raw: CommitProjectionSourceCommitRequest<View>;
declare const turn: WitnessedJoinedSourceCommitRequest<View>;
declare const original: ProjectionSourceCommitSnapshot<View>;
// @ts-expect-error No raw V2 override on the joined port.
mongo.commitProjectionSourceCommit(raw, original);
// @ts-expect-error The joined port requires the original observation.
memory.commitProjectionSourceCommit(turn);
void memory.commitProjectionSourceCommit(turn, original);

declare const coordinatorOptions: ProjectionCommitCoordinatorOptions<View>;
const { store: _legacyDefault, ...config } = coordinatorOptions;
const storeBindings = [{ ...mongo.joinedSourceCommitScope, store: mongo }];
createProjectionCommitCoordinator({ ...config, storeBindings });
// @ts-expect-error Select one store binding form, not both.
createProjectionCommitCoordinator({ ...coordinatorOptions, storeBindings });
// @ts-expect-error A binding must identify the exact projection generation.
createProjectionCommitCoordinator({ ...config, storeBindings: [{ projectionName: 'boards', store: mongo }] });
