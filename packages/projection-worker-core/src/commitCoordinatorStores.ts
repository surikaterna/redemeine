import type { ProjectionSourceCommitStorePort } from '@redemeine/projection-runtime-core';
import type { ProjectionCommitCoordinatorInput } from './commitCoordinatorContracts';
import type { ProjectionCommitRegistryInput } from './commitRegistrationContracts';
import { assertJoinSeedConfiguration } from './joinSeedReaders';

const key = (name: string, generation: string) => JSON.stringify([name, generation]);

function assertPort<T>(entry: ProjectionCommitRegistryInput<T>, store: ProjectionSourceCommitStorePort<T>, explicit: boolean): void {
  const { definition, generation } = entry;
  if (!store || typeof store.loadProjectionSourceCommitSnapshot !== 'function' || typeof store.commitProjectionSourceCommit !== 'function')
    throw new Error('Invalid projection source commit store port.');
  const scope = store.joinedSourceCommitScope;
  if (
    (explicit && definition.joinMembership === 'set-v1' && !scope) ||
    (scope &&
      (definition.joinMembership !== 'set-v1' ||
        scope.projectionName !== definition.name ||
        scope.projectionGeneration !== generation ||
        (definition.joinInitializers?.length && scope.joinSeedVersion !== 1)))
  )
    throw new Error(`Projection store scope mismatch for '${definition.name}' generation '${generation}'.`);
}

function selectBindings<T>(options: ProjectionCommitCoordinatorInput<T>): readonly ProjectionSourceCommitStorePort<T>[] {
  const hasShared = 'store' in options;
  if (hasShared && 'storeBindings' in options) throw new Error('Specify either a shared store or per-definition store bindings.');
  if (hasShared) {
    const { store } = options;
    if (!store) throw new Error('Missing projection source commit store.');
    if (options.definitions.length > 1 && options.definitions.some(({ definition }) => definition.joinMembership === 'set-v1')) {
      throw new Error('Multi-definition set-v1 registries require per-definition store bindings.');
    }
    return options.definitions.map((entry) => {
      assertPort(entry, store, false);
      return store;
    });
  }
  const { storeBindings } = options;
  if (!Array.isArray(storeBindings) || storeBindings.length !== options.definitions.length) {
    throw new Error('Store bindings must cover every projection definition exactly once.');
  }
  const bindings = new Map<string, ProjectionSourceCommitStorePort<T>>();
  const ports = new Set<ProjectionSourceCommitStorePort<T>>();
  for (const binding of storeBindings) {
    if (!binding || typeof binding.projectionName !== 'string' || typeof binding.projectionGeneration !== 'string') {
      throw new Error('Invalid projection store binding.');
    }
    const id = key(binding.projectionName, binding.projectionGeneration);
    if (bindings.has(id) || ports.has(binding.store)) throw new Error('Duplicate projection store binding.');
    bindings.set(id, binding.store);
    ports.add(binding.store);
  }
  return options.definitions.map((entry) => {
    const port = bindings.get(key(entry.definition.name, entry.generation));
    if (!port) throw new Error(`Missing projection store binding for '${entry.definition.name}'.`);
    assertPort(entry, port, true);
    return port;
  });
}

export function resolveCoordinatorStores<T>(options: ProjectionCommitCoordinatorInput<T>): readonly ProjectionSourceCommitStorePort<T>[] {
  const stores = selectBindings(options);
  for (const [index, entry] of options.definitions.entries()) {
    const manifest = options.manifest.definitions[index]!;
    const store = stores[index]!;
    if (manifest.joinMembership && (store.joinMembershipCapability !== manifest.joinMembership || entry.definition.deduplication.strategy === 'in_document')) {
      throw new Error('Join membership sets require a capable store and own_record or none.');
    }
    assertJoinSeedConfiguration(entry.definition, entry.joinSeedReaders ?? [], manifest.joinSeeds, store.joinSeedCapability === 'atomic-join-seed-v1');
    if (entry.projectionChanges !== undefined && store.projectionChangesCapability !== 'atomic-turn-receipts-v1') {
      throw new Error('Store does not support atomic projection_changes turn receipts.');
    }
  }
  return stores;
}
