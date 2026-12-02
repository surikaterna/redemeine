import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createProjection, type ProjectionQueueRegistryManifest, projectionUuidToBase64Url22 } from '@redemeine/projection-runtime-core';
import {
  type MongoProjectionChangesRecord,
  MongoProjectionStore,
  type ProjectionDedupeRecord,
  type ProjectionDocumentRecord,
  type ProjectionJoinMembershipRecord
} from '@redemeine/projection-runtime-store-mongodb';
import type { Db, Document, MongoClient } from 'mongodb';
import {
  approvalDigest,
  createTapewormMongoCompleteCommitRangeReader,
  type JoinedApproval,
  type JoinedInventory,
  joinedMembershipSeedRow,
  MongoProjectionTransportStore,
  normalizeProjectionRegistryDefinitions,
  type ProjectionTransportDocument,
  projectionDefinitionHash,
  projectionDefinitionRegistryDigest,
  projectionQueueRegistryDigest,
  projectionRuntimeConfigurationDigest,
  type TapewormProjectionCommit
} from '../src';

const orderId = 'Order42';
const amended = 'order_line.amended';
const artifact = `sha256:${'a'.repeat(64)}` as const;
const timestamp = '2026-12-02T00:00:00.000Z';
const path = { aggregateType: 'Order', aggregateId: orderId };
const generation = 'v1';
const order = {
  aggregateType: 'Order',
  pure: { eventProjectors: { amend(_state: unknown, _event: { payload: { targets: string[] } }) {} } },
  types: { events: { amend: amended } }
};
const sailing = { aggregateType: 'Sailing', pure: { eventProjectors: {} } };
type State = { id: string; amendments: number; attached: boolean };
export type Scenario = { joined: boolean; recording: boolean };

function initial(id: string): State {
  return { id, amendments: 0, attached: true };
}

function definition(joined: boolean) {
  if (!joined)
    return createProjection('order', initial)
      .from(order, {
        amend(draft) {
          draft.amendments++;
        }
      })
      .identity((event) => event.aggregateId)
      .deduplication({ strategy: 'in_document' })
      .build();
  return createProjection('sailing_overview', initial)
    .from(sailing, {})
    .join(order, {
      amend(draft, event, context) {
        draft.amendments++;
        draft.attached = event.payload.targets.includes(draft.id);
        if (draft.attached) context.subscribeTo(order, event.aggregateId);
        else context.unsubscribeFrom(order, event.aggregateId);
      }
    })
    .joinRight(order, { amend: (event) => event.payload.targets })
    .deduplication({ strategy: 'own_record' })
    .build();
}

function registry(queue: string, sourceId: string, { joined, recording }: Scenario) {
  const projection = definition(joined);
  const scope = { projectionName: projection.name, generation };
  const policy = recording ? { projectionChanges: 'changes' } : {};
  const definitions = [{ definition: projection, generation, ...policy }];
  const configurations = normalizeProjectionRegistryDefinitions(definitions, [{}]);
  const entries = [
    {
      ...scope,
      ...policy,
      ...(joined ? { joined: true as const, joinMembership: 'set-v1' as const } : {}),
      definitionHash: projectionDefinitionHash(configurations[0]!, artifact),
      sourceSelectors: joined ? ['Sailing', 'Order'] : ['Order']
    }
  ];
  const body: Omit<ProjectionQueueRegistryManifest, 'manifestId'> = {
    version: 1,
    queueId: queue,
    registryGeneration: generation,
    definitions: entries,
    sourceStartAnchors: { [sourceId]: 1 },
    identity: {
      version: 1,
      executableCodeArtifactDigest: artifact,
      normalizedDefinitionRegistryDigest: projectionDefinitionRegistryDigest(entries),
      normalizedRuntimeConfigurationDigest: projectionRuntimeConfigurationDigest(configurations)
    }
  };
  return { scope, definitions, manifest: { ...body, manifestId: projectionQueueRegistryDigest(body) } };
}

function fixtureCollections(db: Db) {
  return {
    source: db.collection<TapewormProjectionCommit>('source'),
    views: db.collection<ProjectionDocumentRecord<State>>('views'),
    members: db.collection<ProjectionJoinMembershipRecord>('members'),
    progress: db.collection<ProjectionDedupeRecord>('progress'),
    changes: db.collection<MongoProjectionChangesRecord>('changes'),
    transportRows: db.collection<ProjectionTransportDocument>('transport'),
    approvals: db.collection<JoinedApproval>('approvals')
  };
}

function joinedInventory(db: Db, scope: { projectionName: string; generation: string }): JoinedInventory {
  return { ...scope, links: db.collection<Document & { _id: string }>('members'), documents: db.collection<Document & { _id: string }>('views') };
}

export async function prepareFixture(db: Db, client: MongoClient, queue: string, scenario: Scenario) {
  const sourceId = randomUUID();
  const config = registry(queue, sourceId, scenario);
  const { scope, manifest } = config;
  const collections = fixtureCollections(db);
  const { source, views, members, progress, changes, transportRows, approvals } = collections;
  const reader = createTapewormMongoCompleteCommitRangeReader({ collection: source, partitionId: queue });
  const transport = new MongoProjectionTransportStore({
    collection: transportRows,
    mongoClient: client,
    manifest,
    cutoverReadiness: { reader },
    ...(scenario.joined ? { joinedApprovals: approvals, joinedInventories: [joinedInventory(db, scope)] } : {})
  });
  const store = new MongoProjectionStore({
    collection: views,
    dedupeCollection: progress,
    linkCollection: db.collection('scalar'),
    joinMembershipCollection: members,
    changeCollection: changes,
    mongoClient: client
  });
  const makeCommit = (sequence: number, targets: string[]): TapewormProjectionCommit => ({
    id: randomUUID(),
    partitionId: queue,
    streamId: sourceId,
    commitSequence: sequence,
    events: [{ ...path, id: randomUUID(), type: amended, version: sequence, timestamp, payload: { targets } }]
  });
  await source.createIndex({ streamId: 1, commitSequence: 1 }, { name: 'sourceRange', unique: true });
  await source.insertOne(makeCommit(0, scenario.joined ? ['A', 'B'] : []));
  const viewIds = scenario.joined ? ['A', 'B', 'C', 'D'] : [orderId, 'D'];
  // Seed the native format so the benchmark does not exercise legacy fencing.
  await views.insertMany(viewIds.map((id) => ({ _id: id, state: initial(id), updatedAt: timestamp, v2Revision: 1, v2WriteId: randomUUID() })));
  if (scenario.joined) await approveJoin(collections, manifest, scope);
  await installBaseline(transport, manifest, sourceId, scope, scenario.joined);
  return { ...config, ...collections, transport, sourceId, reader, store, makeCommit };
}

async function installBaseline(
  transport: MongoProjectionTransportStore,
  manifest: ProjectionQueueRegistryManifest,
  sourceId: string,
  scope: { projectionName: string; generation: string },
  joined: boolean
) {
  await transport.installAcceptedBaseline({
    version: 2,
    kind: 'existing',
    queueBindingId: manifest.queueId,
    manifestId: manifest.manifestId,
    registryGeneration: generation,
    sourceId,
    startAnchor: 1,
    lastAcceptedSequence: 0,
    operator: 'delivery-io',
    acceptedAt: timestamp,
    acknowledgesUnverifiedHistoryAndCutoff: true,
    oldWriterStoppedBy: 'delivery-io',
    oldWriterStoppedAt: timestamp,
    queueTailReadinessReference: 'synthetic indexed source',
    strategyScope: [{ ...scope, strategy: joined ? 'own_record' : 'in_document', stableSingleTarget: !joined }]
  });
}

async function approveJoin(
  { members, views, transportRows, approvals }: ReturnType<typeof fixtureCollections>,
  { queueId, manifestId, registryGeneration }: ProjectionQueueRegistryManifest,
  scope: { projectionName: string; generation: string }
) {
  const set = { ...path, targetDocumentIds: ['A', 'B'] };
  await members.insertOne(joinedMembershipSeedRow(scope, set));
  const approval = {
    _id: `joined_approval:${queueId}`,
    kind: 'joined_approval' as const,
    queueBindingId: queueId,
    manifestId,
    registryGeneration,
    approvalNamespace: approvals.namespace,
    transportNamespace: transportRows.namespace,
    approvedBy: 'delivery-io',
    approvedAt: timestamp,
    inventories: [
      {
        ...scope,
        linkNamespace: members.namespace,
        documentNamespace: views.namespace,
        format: 'set-v1' as const,
        expectedSets: [set],
        maxLinkRows: 1,
        maxEdges: 2,
        maxTargetBytes: 2048
      }
    ]
  };
  await approvals.insertOne({ ...approval, digest: approvalDigest(approval) });
}

export type Fixture = Awaited<ReturnType<typeof prepareFixture>>;

export async function assertDurable(fixture: Fixture, scenario: Scenario, commit: TapewormProjectionCommit, targets: readonly string[]) {
  const sequence = commit.commitSequence;
  const docs = await fixture.views.find().sort({ _id: 1 }).toArray();
  assert.deepEqual(
    docs.map(({ v2Revision }) => v2Revision),
    docs.map(({ _id }) => (_id === 'D' ? 1 : sequence + 1))
  );
  assert.deepEqual(
    docs.map(({ state }) => state),
    scenario.joined
      ? ['A', 'B', 'C', 'D'].map((id) => ({
          ...initial(id),
          amendments: id === 'D' ? 0 : sequence,
          attached: id === 'D' || targets.includes(id)
        }))
      : [initial('D'), { ...initial(orderId), amendments: sequence }]
  );
  const membership = await fixture.members.find().toArray();
  assert.deepEqual(
    membership.map(({ aggregateType, aggregateId, targetDocumentIds, revision }) => ({ aggregateType, aggregateId, targetDocumentIds, revision })),
    scenario.joined ? [{ ...path, targetDocumentIds: targets, revision: sequence }] : []
  );
  const progress = await fixture.progress.find().toArray();
  assert.deepEqual(
    progress.map(({ sourceId, commitSequence }) => ({ sourceId, commitSequence })),
    scenario.joined ? [{ sourceId: fixture.sourceId, commitSequence: sequence }] : []
  );
  const inline = docs.flatMap(({ _id, sourceProgress }) => (sourceProgress ? [{ _id, sourceProgress }] : []));
  assert.deepEqual(inline, scenario.joined ? [] : [{ _id: orderId, sourceProgress: { [projectionUuidToBase64Url22(fixture.sourceId)]: sequence } }]);
  assert.equal(await fixture.transport.loadCoveredThrough(fixture.manifest.queueId, fixture.sourceId), sequence);
  await assertReceipt(fixture, scenario, commit);
}

async function assertReceipt(fixture: Fixture, scenario: Scenario, commit: TapewormProjectionCommit) {
  const receipts = await fixture.changes.find({ commitSequence: commit.commitSequence }).toArray();
  assert.deepEqual(
    receipts.map(({ commitId, sourceId, projectionName, collection }) => ({ commitId, sourceId, projectionName, collection })),
    scenario.recording ? [{ commitId: commit.id, sourceId: fixture.sourceId, projectionName: fixture.scope.projectionName, collection: 'changes' }] : []
  );
  if (!scenario.recording) return;
  const receipt = receipts[0];
  assert(receipt?.kind === 'projection_changes');
  assert.deepEqual(
    receipt.targets
      .map(({ targetDocumentId, transitions }) => ({
        targetDocumentId,
        events: transitions.map(({ eventId }) => eventId)
      }))
      .sort((a, b) => a.targetDocumentId.localeCompare(b.targetDocumentId)),
    (scenario.joined ? ['A', 'B', 'C'] : [orderId]).map((id) => ({ targetDocumentId: id, events: [commit.events[0]?.id] }))
  );
}
