import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { CollationOptions, Db, Document, MongoClient } from 'mongodb';
import {
  createMongoJoinedSourceCommitStore, type MongoProjectionChangesRecord, type ProjectionDocumentRecord, type ProjectionJoinMembershipRecord
} from '@redemeine/projection-runtime-store-mongodb';
import {
  approvalDigest, MongoProjectionTransportStore, type AcceptedBaseline,
  type JoinedApproval, type ProjectionTransportDocument, type TapewormMongoRangeReader
} from '../src';
import { coordinator, fixtureOptions, joinedFixtureScope, manifest, orderId, path, routed, snapshot, type State, turn } from './joinMembershipFixture';
import { completed } from './joinMembershipScenarios';
import { nativeJoinedInventory } from './nativeJoinedApprovalFixture';

export async function seedCutover(db: Db, client: MongoClient, source: string,
  collations: { views?: CollationOptions; memberships?: CollationOptions } = {}) {
  const registry = manifest('forward-cutover', { [source]: 1 });
  const { queueId, manifestId, registryGeneration } = registry;
  const collection = db.collection<ProjectionTransportDocument>('transport');
  const joinedApprovals = db.collection<JoinedApproval>('approvals');
  const members = await db.createCollection<Document & { _id: string }>('memberships', collations.memberships ? { collation: collations.memberships } : {});
  const docs = await db.createCollection<Document & { _id: string }>('views', collations.views ? { collation: collations.views } : {});
  const scope = { projectionName: 'boards', generation: 'set-generation' };
  const { store } = createMongoJoinedSourceCommitStore<State>({
    scope: joinedFixtureScope,
    collection: db.collection<ProjectionDocumentRecord<State>>(docs.collectionName),
    joinMembershipCollection: db.collection<ProjectionJoinMembershipRecord>(members.collectionName),
    changeCollection: db.collection<MongoProjectionChangesRecord>('changes'),
    linkCollection: db.collection('set-generation-unused-scalar'),
    dedupeCollection: db.collection('set-progress'), mongoClient: client
  });
  const fixture = fixtureOptions(store);
  const reader: TapewormMongoRangeReader = { ...fixture.rangeReader, initialize: async () => {}, probeSource: async () => 1,
    getIndexName: () => 'synthetic-source-index',
    getQueryObservation: () => ({ cursorMethod: 'find.sort.hint.limit.batchSize.asyncIterator', maxReturnedBytes: 0,
      maxReturnedDocuments: 0, sourceProbeMethod: 'findOne.hint + find.sort(-1).hint.limit(1)' }) };
  const makeTransport = (links = members) => new MongoProjectionTransportStore({ collection, joinedApprovals, mongoClient: client,
    manifest: registry, joinedInventories: [{ ...scope, links, documents: docs }], cutoverReadiness: { reader } });
  const transport = makeTransport();
  const baseline: AcceptedBaseline = { version: 2, kind: 'existing', queueBindingId: queueId, manifestId, registryGeneration,
    sourceId: source, startAnchor: 1, lastAcceptedSequence: 0, operator: 'operator', acceptedAt: new Date().toISOString(),
    acknowledgesUnverifiedHistoryAndCutoff: true, oldWriterStoppedBy: 'operator', oldWriterStoppedAt: new Date().toISOString(),
    queueTailReadinessReference: 'synthetic fixture',
    strategyScope: [{ ...scope, strategy: 'own_record', stableSingleTarget: false }] };
  await transport.installAcceptedBaseline(baseline);
  return { scope, registry, collection, joinedApprovals, members, docs, store, fixture, makeTransport, transport };
}

export async function runJoinMembershipCutover(db: Db, client: MongoClient): Promise<void> {
  const source = randomUUID();
  const { scope, registry, collection, joinedApprovals, members, docs, store, fixture, makeTransport, transport } =
    await seedCutover(db, client, source);
  const { queueId, manifestId, registryGeneration } = registry;
  const adopted = `joined_adoption:${queueId}`;
  const inventory = nativeJoinedInventory({ ...scope, links: members, documents: docs });
  const approval = { _id: `joined_approval:${queueId}`, kind: 'joined_approval' as const, queueBindingId: queueId,
    manifestId, registryGeneration, approvalNamespace: joinedApprovals.namespace, transportNamespace: collection.namespace,
    approvedBy: 'operator', approvedAt: new Date().toISOString(), inventories: [inventory] };
  const verify = () => transport.verifyJoinedCutover(queueId, source);
  await assert.rejects(verify, /approval/);
  await joinedApprovals.insertOne({ ...approval, digest: approvalDigest(approval) });
  await members.insertOne({ _id: 'imported', ...path, format: 'set-v1', revision: 0, targetDocumentIds: ['A'] });
  await assert.rejects(verify, /must be empty/);
  await members.deleteOne({ _id: 'imported' });
  await docs.insertOne({ _id: 'A', state: { id: 'A', visits: [] }, updatedAt: new Date().toISOString() });
  await assert.rejects(verify, /must be empty/);
  assert.equal(await collection.findOne({ _id: adopted }), null);
  await docs.deleteOne({ _id: 'A' });
  await verify();
  const restarted = makeTransport();
  const runtime = coordinator({ ...fixture, queueBindingId: queueId, manifest: registry, sourceOrder: restarted });
  await completed(runtime, turn(source, 1, orderId, [[routed, { targets: ['A', 'B'], attachAll: true }], ['ordinary']]));
  assert.deepEqual((await snapshot(store, source, ['A', 'B'])).targets.map(({ state }) => state?.visits),
    [['routed', 'ordinary'], ['routed', 'ordinary']]);
  assert.equal((await db.collection('set-progress').findOne({ sourceId: source }))?.acceptedBaselineSequence, 0);
  await makeTransport().verifyJoinedCutover(queueId, source);
  assert.equal(await restarted.loadCoveredThrough(queueId, source), 1);
  assert.equal((await members.findOne())?.revision, 1);
}
