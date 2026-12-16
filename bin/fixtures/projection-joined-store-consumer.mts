/// <reference types="node" />
import assert from 'node:assert/strict';
import { createProjection } from '@redemeine/projection';
import type { ProjectionGreenfieldCommitStore, ProjectionGreenfieldSnapshotRequest, ProjectionSourceCommit } from '@redemeine/projection-runtime-core';
import { InMemoryGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-inmemory';
import { MongoGreenfieldProjectionStore, type MongoGreenfieldProjectionRegistration } from '@redemeine/projection-runtime-store-mongodb';
import { openGreenfieldProjectionService, type GreenfieldProjectionServiceOptions } from '@redemeine/projection-transport/greenfield';
import { createGreenfieldProjectionCommitCoordinator, type GreenfieldProjectionCommitRegistration } from '@redemeine/projection-worker-core';
import type { MongoClient } from 'mongodb';

type View = { count: number };
const order = {
  aggregateType: 'Order',
  pure: { eventProjectors: { added: (_state: unknown, _event: { payload: { boardId: string } }) => undefined } }
};
const definition = createProjection('boards', (): View => ({ count: 0 }))
  .from({ aggregateType: 'Board', pure: { eventProjectors: {} } }, {})
  .join(order, {
    added(view, event, ctx) {
      view.count++;
      ctx.subscribeTo(order, event.aggregateId);
    }
  })
  .joinRight(order, { added: (event) => event.payload.boardId })
  .deduplication({ strategy: 'in_document' })
  .build();

const registration: GreenfieldProjectionCommitRegistration<View> = { generation: 'v1', definition };
type ServiceOptions = GreenfieldProjectionServiceOptions<[View]>;
const hosted: ServiceOptions['definitions'][0] = { ...registration, viewCollection: 'views' };
const scope = { projectionName: definition.name, projectionGeneration: registration.generation };
const projection: MongoGreenfieldProjectionRegistration = { ...scope, viewCollection: hosted.viewCollection, directOnly: false };

const input: ProjectionSourceCommit = {
  streamId: '00000000-0000-4000-8000-000000000010',
  commitId: '00000000-0000-4000-8000-000000000011',
  commitSequence: 0,
  events: [
    {
      eventId: '00000000-0000-4000-8000-000000000012',
      eventIndex: 0,
      streamVersion: 0,
      aggregateType: 'Order',
      aggregateId: 'one',
      type: 'Order.added.event',
      timestamp: '2026-11-19T00:00:00.000Z',
      payload: { boardId: 'chosen' }
    }
  ]
};

const request: ProjectionGreenfieldSnapshotRequest = {
  ...scope,
  sourceId: input.streamId,
  progressPlacement: 'in_document',
  targetDocumentIds: [],
  routedMemberships: []
};

async function joinedDispatch(store: ProjectionGreenfieldCommitStore) {
  assert.equal(store.joinSeedCapability, 'atomic-v1');
  for (const method of ['save', 'delete', 'commitAtomic', 'commitAtomicMany', 'getCheckpoint']) assert(!(method in store), method);
  // An empty snapshot exercises scope resolution and the callback without issuing Mongo reads.
  const sizes = await store.loadProjectionSourceCommitSnapshot(request, async ({ targets, memberships }) => [targets.size, memberships.size]);
  assert.deepEqual(sizes, [0, 0]);
  const dispatch = createGreenfieldProjectionCommitCoordinator({ store, definitions: [registration] });
  assert.equal(dispatch.prepareDirect, undefined);
  return dispatch;
}

export async function verifyJoinedStores(client: MongoClient) {
  const memory = new InMemoryGreenfieldProjectionStore();
  const dispatch = await joinedDispatch(memory);
  assert.equal((await dispatch.process(input)).status, 'completed');
  const target = memory.inspectTarget(request, 'chosen');
  assert.deepEqual(target?.state, { count: 1 });
  assert.equal(target?.sequence, 0);
  assert.deepEqual(memory.inspectMembers(scope, { aggregateType: 'Order', aggregateId: 'one' }), ['chosen']);

  const options = { client, database: 'packed_greenfield' };
  const mongo = new MongoGreenfieldProjectionStore({ ...options, projections: [projection] });
  try {
    await joinedDispatch(mongo);
    await assert.rejects(
      mongo.loadProjectionSourceCommitSnapshot({ ...request, projectionGeneration: 'other' }, async () => null),
      /Unregistered/
    );
  } finally {
    await mongo.close();
  }

  // A routed membership must fail before any database I/O in a misconfigured direct-only namespace.
  const direct = new MongoGreenfieldProjectionStore({ ...options, projections: [{ ...projection, directOnly: true }] });
  try {
    const misconfigured = await joinedDispatch(direct);
    const result = await misconfigured.process(input);
    assert.equal(result.status, 'terminal');
    assert.match(result.reason, /Joined route in direct-only Mongo scope/);
  } finally {
    await direct.close();
  }
}

// Compile only: the hosted owner opens real connections.
function checkContracts(options: Omit<ServiceOptions, 'definitions'>, store: ProjectionGreenfieldCommitStore) {
  void openGreenfieldProjectionService({ ...options, definitions: [hosted] });
  // @ts-expect-error The hosted registration also requires a physical view collection.
  void openGreenfieldProjectionService({ ...options, definitions: [registration] });
  // @ts-expect-error No generation-free registration.
  createGreenfieldProjectionCommitCoordinator({ store, definitions: [{ definition }] });
  // @ts-expect-error No indexed store bindings on unified dispatch.
  createGreenfieldProjectionCommitCoordinator({ store, definitions: [registration], storeBindings: [] });
  // @ts-expect-error Mongo must declare whether this scope is direct-only.
  const incomplete: MongoGreenfieldProjectionRegistration = { ...scope, viewCollection: hosted.viewCollection };
  // @ts-expect-error A source envelope is not an atomic storage plan.
  void store.commitProjectionSourceCommit(input);
  // @ts-expect-error A snapshot requires a planning callback.
  void store.loadProjectionSourceCommitSnapshot(request);
  // @ts-expect-error No blind upsert on the shared port.
  store.save;
  void incomplete;
}
void checkContracts;
