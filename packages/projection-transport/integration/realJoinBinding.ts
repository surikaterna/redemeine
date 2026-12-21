import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createProjection } from '@redemeine/projection';
import {
  createProjectionDispatchBindingProof,
  ProjectionDispatchBindingMismatchError,
  type ProjectionQueueRegistryManifest
} from '@redemeine/projection-runtime-core';
import type { Db, Document, MongoClient } from 'mongodb';
import {
  approvalDigest,
  createTapewormMongoCompleteCommitRangeReader,
  MongoProjectionTransportStore,
  normalizeProjectionRegistryDefinitions,
  projectionDefinitionHash,
  projectionDefinitionRegistryDigest,
  projectionQueueRegistryDigest,
  projectionRuntimeConfigurationDigest,
  type JoinedApproval,
  type ProjectionTransportDocument,
  type TapewormProjectionCommit
} from '../src';
import { orderId, path, type State } from './joinMembershipFixture';
import { nativeJoinedInventory } from './nativeJoinedApprovalFixture';

const scope = { projectionName: 'boards', generation: 'g1' };
const board = { aggregateType: 'Board', pure: { eventProjectors: {} } };
const order = { aggregateType: 'Order', pure: { eventProjectors: { ordinary() {} } } };
const artifact = `sha256:${'a'.repeat(64)}` as const;
export function joinBindingConfiguration(set: boolean, recording: boolean, source: string) {
  const queueId = 'bind-scope';
  const builder = createProjection('boards', (id): State => ({ id, visits: [] }))
    .from(board, {})
    .join(order, {
      ordinary(draft, event, ctx) {
        draft.visits.push('ordinary');
        if (set && event.sequence === 1) ctx.subscribeTo(order, event.aggregateId);
      }
    });
  if (set) builder.joinRight(order, { ordinary: (event) => (event.sequence === 1 ? ['A', 'B'] : null) });
  const policy = recording ? { projectionChanges: 'join-changes' } : {};
  const definitions = [{ definition: builder.deduplication({ strategy: 'own_record' }).build(), generation: scope.generation, ...policy }];
  const config = normalizeProjectionRegistryDefinitions(definitions, [{}]);
  const entries = [
    {
      ...scope,
      joined: true as const,
      ...(set ? { joinMembership: 'set-v1' as const } : {}),
      ...policy,
      sourceSelectors: ['Board', 'Order'],
      definitionHash: projectionDefinitionHash(config[0]!, artifact)
    }
  ];
  const body: Omit<ProjectionQueueRegistryManifest, 'manifestId'> = {
    version: 1,
    queueId,
    registryGeneration: 'registry-v1',
    definitions: entries,
    sourceStartAnchors: { [source]: 1 },
    identity: {
      version: 1,
      normalizedDefinitionRegistryDigest: projectionDefinitionRegistryDigest(entries),
      normalizedRuntimeConfigurationDigest: projectionRuntimeConfigurationDigest(config),
      executableCodeArtifactDigest: artifact
    }
  };
  return { definitions, manifest: { ...body, manifestId: projectionQueueRegistryDigest(body) } };
}

async function sourceFixture(db: Db, source: string, queueId: string) {
  const collection = db.collection<TapewormProjectionCommit>('source');
  await collection.createIndex({ streamId: 1, commitSequence: 1 }, { name: 'sourceRange', unique: true });
  const commits = [0, 1, 2].map((seq) => ({
    id: randomUUID(),
    streamId: source,
    partitionId: queueId,
    commitSequence: seq,
    events: [{ ...path, id: randomUUID(), type: 'ordinary', payload: {}, version: seq, timestamp: new Date().toISOString() }]
  }));
  await collection.insertMany(commits);
  const reader = createTapewormMongoCompleteCommitRangeReader({ collection, partitionId: queueId });
  return { reader };
}

export async function seedJoinBinding(
  db: Db,
  client: MongoClient,
  boundSet: boolean,
  registry: ProjectionQueueRegistryManifest,
  source: string,
  deferAdoption = false
) {
  const { queueId, manifestId, registryGeneration } = registry;
  const collection = db.collection<ProjectionTransportDocument>('transport');
  const joinedApprovals = db.collection<JoinedApproval>('approvals');
  const links = db.collection<Document & { _id: string }>(boundSet ? 'members' : 'scalar');
  const docs = db.collection<Document & { _id: string }>('views');
  if (boundSet) {
    await db.createCollection(links.collectionName);
    await db.createCollection(docs.collectionName);
  } else {
    await docs.insertMany(['A', 'B'].map((id) => ({ _id: id, state: { id, visits: [] }, updatedAt: new Date().toISOString() })));
  }
  const item = { ...scope, linkNamespace: links.namespace, documentNamespace: docs.namespace, maxLinkRows: 1 };
  const scalar = { ...path, targetDocId: 'A' };
  const inventory = boundSet ? nativeJoinedInventory({ ...scope, links, documents: docs }) : { ...item, expected: [scalar] };
  if (!boundSet)
    await links.insertOne({
      _id: [scope.projectionName, scope.generation, path.aggregateType, orderId].join('\0'),
      ...scalar,
      createdAt: new Date().toISOString(),
      v2Revision: 0
    });
  const indexed = await sourceFixture(db, source, queueId);
  const { reader } = indexed;
  const sourceOrder = new MongoProjectionTransportStore({
    collection,
    joinedApprovals,
    mongoClient: client,
    manifest: registry,
    joinedInventories: [{ ...scope, links, documents: docs }],
    cutoverReadiness: { reader }
  });
  await sourceOrder.installAcceptedBaseline({
    version: 2,
    kind: 'existing',
    queueBindingId: queueId,
    manifestId,
    registryGeneration,
    sourceId: source,
    startAnchor: 1,
    lastAcceptedSequence: 0,
    operator: 'test',
    acceptedAt: new Date().toISOString(),
    acknowledgesUnverifiedHistoryAndCutoff: true,
    oldWriterStoppedAt: new Date().toISOString(),
    oldWriterStoppedBy: 'test',
    queueTailReadinessReference: 'indexed fixture',
    strategyScope: [{ ...scope, strategy: 'own_record', stableSingleTarget: false }]
  });
  const approval = {
    _id: `joined_approval:${queueId}`,
    kind: 'joined_approval' as const,
    queueBindingId: queueId,
    manifestId,
    registryGeneration,
    approvalNamespace: joinedApprovals.namespace,
    transportNamespace: collection.namespace,
    approvedBy: 'test',
    approvedAt: new Date().toISOString(),
    inventories: [inventory]
  };
  await joinedApprovals.insertOne({ ...approval, digest: approvalDigest(approval) });
  if (!deferAdoption) await sourceOrder.verifyJoinedCutover(queueId, source);
  return { indexed, docs, links, collection, sourceOrder };
}

export async function runJoinBinding(db: Db, client: MongoClient, boundSet: boolean, recording: boolean) {
  const source = randomUUID();
  const bound = joinBindingConfiguration(boundSet, recording, source);
  const wrong = joinBindingConfiguration(!boundSet, recording, source);
  const { queueId } = bound.manifest;
  const {
    indexed: { reader },
    docs,
    links,
    collection,
    sourceOrder
  } = await seedJoinBinding(db, client, boundSet, bound.manifest, source);
  const range = await reader.readCompleteRange({ sourceId: source, afterSequence: 1, throughSequence: 2, maxCommits: 1, maxBytes: 100_000 });
  assert.equal(range.status, 'complete');
  const later = range.commits[0]!.commit;
  const changes = db.collection('changes');
  const progress = db.collection('progress');
  const beforeLinks = await links.find().toArray();
  await assert.rejects(
    sourceOrder.admitForDispatch(later, queueId, undefined as unknown as ReturnType<typeof createProjectionDispatchBindingProof>),
    /missing dispatch proof/
  );
  for (const manifest of [wrong.manifest, { ...wrong.manifest, manifestId: bound.manifest.manifestId, identity: bound.manifest.identity }]) {
    await assert.rejects(sourceOrder.admitForDispatch(later, queueId, createProjectionDispatchBindingProof(manifest)), ProjectionDispatchBindingMismatchError);
  }
  assert.equal(await collection.countDocuments({ kind: 'coverage' }), 0);
  assert.equal(await progress.countDocuments(), 0);
  assert.equal(await changes.countDocuments(), 0);
  assert.deepEqual(await links.find().toArray(), beforeLinks);
  assert.equal(await docs.countDocuments({ v2Revision: { $exists: true } }), 0);

  const proof = createProjectionDispatchBindingProof(bound.manifest);
  assert.deepEqual((await sourceOrder.admitForDispatch(later, queueId, proof)).boundDispatchProof, proof);
  assert.equal(await sourceOrder.loadCoveredThrough(queueId, source), null);
  return { boundSet, recording };
}
