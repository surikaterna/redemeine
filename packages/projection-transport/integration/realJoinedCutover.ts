import { MongoClient, type Collection, type Db, type Document } from 'mongodb';
import type { ProjectionQueueRegistryManifest } from '@redemeine/projection-runtime-core';
import { MongoProjectionStore, type ProjectionDocumentRecord, type ProjectionLinkRecord } from '@redemeine/projection-runtime-store-mongodb';
import {
  approvalDigest,
  MongoProjectionTransportStore,
  type AcceptedBaseline,
  type JoinedApproval,
  type JoinedInventory,
  type ProjectionTransportDocument
} from '../src';
import { createJoinedUsers, verifyOperatorWriteOnce, verifyWorkerApprovalRights, type JoinedAuthFixture } from './realJoinedAuth';
import { verifyMultiInventoryRollback } from './realJoinedMulti';
import { verifyAttestedEmptyInventory } from './realJoinedEmpty';

const uri = process.env.REDEMEINE_MONGO_URI;
if (!uri) throw new Error('REDEMEINE_MONGO_URI required');
const root = new MongoClient(uri);
const name = `zz6h_${Date.now()}`;
const hash = `sha256:${'a'.repeat(64)}` as const;
const sourceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const cases: string[] = [];
function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

interface Scenario {
  readonly projectionName: string;
  readonly queueId: string;
  readonly auth: JoinedAuthFixture;
  readonly adminDb: Db;
  readonly links: Collection<Document & { _id: string }>;
  readonly documents: Collection<Document & { _id: string }>;
  readonly item: JoinedInventory;
  readonly approval: JoinedApproval;
  readonly transportCollection: Collection<ProjectionTransportDocument>;
  readonly workerApprovals: Collection<JoinedApproval>;
  readonly transport: MongoProjectionTransportStore;
  readonly scopedId: string;
}

async function rejectBeforeAdoption(
  transport: MongoProjectionTransportStore,
  queueId: string,
  collection: Collection<ProjectionTransportDocument>,
  reason: string
): Promise<void> {
  let rejected = false;
  try {
    await transport.verifyJoinedCutover(queueId, sourceId);
  } catch {
    rejected = true;
  }
  assert(rejected, `${reason}: gate admitted unsafe state`);
  assert((await collection.findOne({ _id: `joined_adoption:${queueId}` })) === null, `${reason}: adoption was written`);
  assert((await collection.findOne({ _id: `coverage:${queueId}:${sourceId}` })) === null, `${reason}: coverage was written`);
  cases.push(`${queueId}:${reason}:rejected_no_adoption_or_coverage`);
}

function singleManifest(projectionName: string, queueId: string): ProjectionQueueRegistryManifest {
  return {
    version: 1,
    queueId,
    manifestId: hash,
    registryGeneration: 'g1',
    identity: { version: 1, normalizedDefinitionRegistryDigest: hash, normalizedRuntimeConfigurationDigest: hash, executableCodeArtifactDigest: hash },
    definitions: [{ projectionName, generation: 'g1', definitionHash: hash, sourceSelectors: ['Order'], joined: true }],
    sourceStartAnchors: { [sourceId]: 1 }
  };
}

function singleApproval(projectionName: string, queueId: string): JoinedApproval {
  const draft = {
    _id: `joined_approval:${queueId}`,
    kind: 'joined_approval' as const,
    queueBindingId: queueId,
    manifestId: hash,
    registryGeneration: 'g1',
    approvalNamespace: `${name}.joined_approvals`,
    transportNamespace: `${name}.${projectionName}_transport`,
    approvedBy: 'operator',
    approvedAt: new Date().toISOString(),
    inventories: [
      {
        projectionName,
        generation: 'g1',
        linkNamespace: `${name}.${projectionName}_links`,
        documentNamespace: `${name}.${projectionName}_documents`,
        expected: [{ aggregateType: 'Order', aggregateId: 'one', targetDocId: 'target' }],
        maxLinkRows: 3
      }
    ]
  };
  return { ...draft, digest: approvalDigest(draft) };
}

function singleBaseline(projectionName: string, queueId: string): AcceptedBaseline {
  return {
    version: 2,
    kind: 'existing',
    queueBindingId: queueId,
    manifestId: hash,
    registryGeneration: 'g1',
    sourceId,
    lastAcceptedSequence: 0,
    startAnchor: 1,
    operator: 'operator',
    acceptedAt: new Date().toISOString(),
    acknowledgesUnverifiedHistoryAndCutoff: true,
    oldWriterStoppedBy: 'operator',
    oldWriterStoppedAt: new Date().toISOString(),
    queueTailReadinessReference: 'fixture',
    strategyScope: [{ projectionName, generation: 'g1', strategy: 'own_record', stableSingleTarget: false }]
  };
}

function singleScenario(auth: JoinedAuthFixture, adminDb: Db, projectionName: string): Scenario {
  const queueId = `${name}.${projectionName}`;
  const db = auth.workerDb;
  const links = adminDb.collection<Document & { _id: string }>(`${projectionName}_links`);
  const documents = adminDb.collection<Document & { _id: string }>(`${projectionName}_documents`);
  const item: JoinedInventory = {
    projectionName,
    generation: 'g1',
    links: db.collection(`${projectionName}_links`),
    documents: db.collection(`${projectionName}_documents`)
  };
  const transportCollection = db.collection<ProjectionTransportDocument>(`${projectionName}_transport`);
  const workerApprovals = db.collection<JoinedApproval>('joined_approvals');
  const transport = new MongoProjectionTransportStore({
    collection: transportCollection,
    mongoClient: auth.worker,
    manifest: singleManifest(projectionName, queueId),
    joinedInventories: [item],
    joinedApprovals: workerApprovals
  });
  return {
    projectionName,
    queueId,
    auth,
    adminDb,
    links,
    documents,
    item,
    approval: singleApproval(projectionName, queueId),
    transportCollection,
    workerApprovals,
    transport,
    scopedId: [projectionName, 'g1', 'Order', 'one'].join('\u0000')
  };
}

async function setupSingle(s: Scenario): Promise<void> {
  await s.documents.insertOne({ _id: 'target', state: { count: 0 } });
  assert(
    (await s.links.countDocuments({})) === 0 &&
      (await s.auth.workerDb.collection(`${s.projectionName}_dedupe`).countDocuments({})) === 0 &&
      (await s.transportCollection.countDocuments({})) === 0,
    'New per-projection link, progress and transport collections must start empty.'
  );
  cases.push(`${s.projectionName}:new_link_progress_transport_collections_empty_before_seed`);
  await s.transport.initialize();
  await s.transportCollection.insertOne({ _id: `baseline:${s.queueId}:${sourceId}`, kind: 'baseline', record: singleBaseline(s.projectionName, s.queueId) });
}

async function verifyInitialFailures(s: Scenario): Promise<void> {
  const { queueId, projectionName, transport, transportCollection, approval, workerApprovals, auth } = s;
  await rejectBeforeAdoption(transport, queueId, transportCollection, 'missing approval');
  const approvals = auth.operatorDb.collection<JoinedApproval>('joined_approvals');
  await approvals.insertOne(approval);
  await verifyOperatorWriteOnce(approvals, approval);
  await verifyWorkerApprovalRights(workerApprovals, approval._id);
  cases.push(`${projectionName}:operator_insert_only_and_worker_approval_writes_denied_before_activation`);
  await rejectBeforeAdoption(transport, queueId, transportCollection, 'omitted scoped seed');
  assert((await auth.workerDb.collection(`${projectionName}_dedupe`).countDocuments({})) === 0, 'Omission wrote own-record progress');
  await s.links.insertOne({ _id: 'Order:one', aggregateType: 'Order', aggregateId: 'one', targetDocId: 'target', createdAt: new Date().toISOString() });
  await rejectBeforeAdoption(transport, queueId, transportCollection, 'unscoped ghost');
  await s.links.deleteOne({ _id: 'Order:one' });
  await s.links.insertOne({
    _id: s.scopedId,
    aggregateType: 'Order',
    aggregateId: 'one',
    targetDocId: 'target',
    createdAt: new Date().toISOString(),
    v2Revision: 0
  });
  const scoped = await s.links.findOne({ _id: s.scopedId });
  assert((await s.links.countDocuments({})) === 1 && scoped?.v2Revision === 0, 'Only the manually seeded scoped link may exist at adoption.');
  await s.links.deleteOne({ _id: s.scopedId });
  await rejectBeforeAdoption(transport, queueId, transportCollection, 'missing scoped');
  assert(scoped, 'Scoped seed disappeared before missing-link test.');
  await s.links.insertOne(scoped);
  await s.links.updateOne({ _id: s.scopedId }, { $set: { aggregateType: 'Wrong' } });
  await rejectBeforeAdoption(transport, queueId, transportCollection, 'wrong scoped type');
  await s.links.updateOne({ _id: s.scopedId }, { $set: { aggregateType: 'Order' } });
}

async function verifyRemainingFailures(s: Scenario): Promise<void> {
  const { queueId, transport, transportCollection, links, documents, scopedId } = s;
  await links.insertOne({ _id: 'other\u0000g2\u0000Order\u0000one', targetDocId: 'target' });
  await rejectBeforeAdoption(transport, queueId, transportCollection, 'unknown scoped');
  await links.deleteOne({ _id: 'other\u0000g2\u0000Order\u0000one' });
  await links.insertOne({ _id: 'Order:extra', targetDocId: 'target' });
  await rejectBeforeAdoption(transport, queueId, transportCollection, 'unknown unscoped');
  await links.deleteOne({ _id: 'Order:extra' });
  await links.updateOne({ _id: scopedId }, { $set: { targetDocId: null } });
  await rejectBeforeAdoption(transport, queueId, transportCollection, 'tombstoned link');
  await links.updateOne({ _id: scopedId }, { $set: { targetDocId: 'target' } });
  await links.updateOne({ _id: scopedId }, { $set: { aggregateId: 'wrong' } });
  await rejectBeforeAdoption(transport, queueId, transportCollection, 'malformed scoped');
  await links.updateOne({ _id: scopedId }, { $set: { aggregateId: 'one' } });
  await documents.updateOne({ _id: 'target' }, { $set: { tombstone: true } });
  await rejectBeforeAdoption(transport, queueId, transportCollection, 'tombstone target');
  await documents.updateOne({ _id: 'target' }, { $unset: { tombstone: '' } });
  await documents.deleteOne({ _id: 'target' });
  await rejectBeforeAdoption(transport, queueId, transportCollection, 'missing target');
  await documents.insertOne({ _id: 'target', state: { count: 0 } });
  await links.insertMany([
    { _id: 'extra1', targetDocId: 'target' },
    { _id: 'extra2', targetDocId: 'target' },
    { _id: 'extra3', targetDocId: 'target' }
  ]);
  await rejectBeforeAdoption(transport, queueId, transportCollection, 'overflow');
  await links.deleteMany({ _id: { $in: ['extra1', 'extra2', 'extra3'] } });
}

function wrongHandle(s: Scenario): MongoProjectionTransportStore {
  return new MongoProjectionTransportStore({
    collection: s.transportCollection,
    mongoClient: s.auth.worker,
    manifest: singleManifest(s.projectionName, s.queueId),
    joinedInventories: [{ ...s.item, links: s.auth.workerDb.collection(`${s.projectionName}_wrong_links`) }],
    joinedApprovals: s.workerApprovals
  });
}

async function verifyAdoption(s: Scenario): Promise<void> {
  const { queueId, transportCollection, transport, auth, projectionName } = s;
  const wrong = wrongHandle(s);
  await rejectBeforeAdoption(wrong, queueId, transportCollection, 'wrong physical link handle');
  const second = new MongoProjectionTransportStore({
    collection: auth.secondWorkerDb.collection<ProjectionTransportDocument>(`${projectionName}_transport`),
    mongoClient: auth.secondWorker,
    manifest: singleManifest(projectionName, queueId),
    joinedInventories: [
      { ...s.item, links: auth.secondWorkerDb.collection(`${projectionName}_links`), documents: auth.secondWorkerDb.collection(`${projectionName}_documents`) }
    ],
    joinedApprovals: auth.secondWorkerDb.collection<JoinedApproval>('joined_approvals')
  });
  const arrivals = await Promise.allSettled([
    transport.verifyJoinedCutover(queueId, sourceId),
    second.verifyJoinedCutover(queueId, sourceId),
    wrong.verifyJoinedCutover(queueId, sourceId)
  ]);
  assert(
    arrivals[0]?.status === 'fulfilled' &&
      arrivals[1]?.status === 'fulfilled' &&
      arrivals[2]?.status === 'rejected' &&
      (await transportCollection.countDocuments({ _id: `joined_adoption:${queueId}` })) === 1,
    'Independent first adopters did not converge on the single approved inventory'
  );
  cases.push(`${projectionName}:independent_clients_same_approval_one_adoption_conflicting_handle_rejected`);
}

async function commitBaseline(s: Scenario): Promise<void> {
  const { auth, projectionName, documents } = s;
  const db = auth.workerDb;
  const store = new MongoProjectionStore<{ count: number }>({
    collection: db.collection<ProjectionDocumentRecord<{ count: number }>>(`${projectionName}_documents`),
    linkCollection: db.collection<ProjectionLinkRecord>(`${projectionName}_links`),
    dedupeCollection: db.collection(`${projectionName}_dedupe`),
    mongoClient: auth.worker
  });
  await store.initializeProjectionSourceCommitStore();
  const snapshot = await store.loadProjectionSourceCommitSnapshot({
    projectionName,
    projectionGeneration: 'g1',
    targetDocumentIds: ['target'],
    links: [{ aggregateType: 'Order', aggregateId: 'one' }],
    progressStrategy: 'own_record',
    sourceId
  });
  assert(snapshot.links[0]?.targetDocumentId === 'target' && snapshot.links[0]?.revision === 0, 'Seeded link was not read by sourceCommitV2');
  const target = snapshot.targets[0];
  assert(target?.state?.count === 0, 'Existing target missing from snapshot');
  const result = await store.commitProjectionSourceCommit({
    version: 1,
    mode: 'atomic-all',
    projectionName,
    projectionGeneration: 'g1',
    commit: {
      streamId: sourceId,
      commitSequence: 1,
      commitId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      events: [
        {
          eventId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          eventIndex: 0,
          streamVersion: 1,
          aggregateType: 'Order',
          aggregateId: 'one',
          type: 'Changed',
          payload: {},
          timestamp: new Date().toISOString()
        }
      ]
    },
    finalDocuments: [
      {
        targetDocumentId: 'target',
        expectedRevision: target.revision,
        finalDocument: { count: 1 },
        ...(target.legacyOriginal ? { legacyOriginal: target.legacyOriginal } : {})
      }
    ],
    stagedLinks: [],
    progress: { strategy: 'own_record', source: { sourceId, expectedSequence: null, finalSequence: 1 } }
  });
  assert(
    result.status === 'committed' && (await documents.findOne({ _id: 'target' }))?.state?.count === 1,
    'Post-B joined update did not reach existing target'
  );
  cases.push(`${projectionName}:post_B_joined_target_updated_by_worker_store`);
}

async function verifyRestart(s: Scenario): Promise<void> {
  const { links, scopedId, projectionName, transport, queueId, workerApprovals, approval, adminDb } = s;
  await links.updateOne({ _id: scopedId }, { $set: { targetDocId: null, v2Revision: 1 } });
  await transport.verifyJoinedCutover(queueId, sourceId);
  await links.insertOne({
    _id: [projectionName, 'g1', 'Order', 'new'].join('\u0000'),
    aggregateType: 'Order',
    aggregateId: 'new',
    targetDocId: 'target',
    createdAt: new Date().toISOString(),
    v2Revision: 0
  });
  await transport.verifyJoinedCutover(queueId, sourceId);
  await verifyWorkerApprovalRights(workerApprovals, approval._id);
  cases.push(`${projectionName}:worker_approval_writes_denied_after_activation_unsubscribe_restart`);
  const adminApprovals = adminDb.collection<JoinedApproval>('joined_approvals');
  await adminApprovals.updateOne({ _id: approval._id }, { $set: { digest: hash } });
  let rejected = false;
  try {
    await transport.verifyJoinedCutover(queueId, sourceId);
  } catch {
    rejected = true;
  }
  assert(rejected, 'Changed approval digest admitted on restart');
  await adminApprovals.updateOne({ _id: approval._id }, { $set: { digest: approval.digest } });
  rejected = false;
  try {
    await wrongHandle(s).verifyJoinedCutover(queueId, sourceId);
  } catch {
    rejected = true;
  }
  assert(rejected, 'Changed inventory admitted on restart');
  cases.push(`${projectionName}:changed_approval_digest_and_physical_handle_rejected_on_restart`);
}

async function cleanup(auth: JoinedAuthFixture, adminDb: Db): Promise<void> {
  await Promise.all([auth.operator.close(), auth.worker.close(), auth.secondWorker.close()]);
  await adminDb.command({ dropUser: 'zz6h-worker' });
  await adminDb.command({ dropUser: 'zz6h-operator' });
  await adminDb.command({ dropRole: 'zz6h-worker' });
  await adminDb.command({ dropRole: 'zz6h-approval-provisioner' });
  await adminDb.dropDatabase();
  const users = await adminDb.command({ usersInfo: 1 });
  assert(Array.isArray(users.users) && users.users.length === 0, 'Fixture Mongo users were not cleaned up');
  assert(!(await root.db('admin').admin().listDatabases()).databases.some((entry) => entry.name === name), 'Fixture Mongo database was not cleaned up');
  await root.close();
}

async function run(): Promise<void> {
  await root.connect();
  const adminDb = root.db(name);
  const auth = await createJoinedUsers(root, uri!, name);
  const mongoVersion = (await root.db('admin').admin().command({ buildInfo: 1 })).version;
  try {
    for (const projectionName of ['A', 'B']) {
      const scenario = singleScenario(auth, adminDb, projectionName);
      await setupSingle(scenario);
      await verifyInitialFailures(scenario);
      await verifyRemainingFailures(scenario);
      await verifyAdoption(scenario);
      await commitBaseline(scenario);
      await verifyRestart(scenario);
    }
    cases.push(...(await verifyMultiInventoryRollback(root, auth, name, sourceId, hash)));
    cases.push(...(await verifyAttestedEmptyInventory(root, auth, name, sourceId, hash)));
  } finally {
    await cleanup(auth, adminDb);
  }
  console.log(
    JSON.stringify({
      gitSha: process.env.REDEMEINE_GIT_SHA,
      database: name,
      scope: 'mongo_joined_cutover',
      mongoImage: process.env.REDEMEINE_MONGO_DIGEST,
      versions: { mongo: mongoVersion },
      auth: 'operator_insert_only_worker_approval_read_only_collection_scoped_roles',
      cases,
      mongoUsersAndDatabaseCleaned: true
    })
  );
}

await run();
