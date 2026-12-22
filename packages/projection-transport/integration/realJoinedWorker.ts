import { MongoClient, type Collection, type Db, type Document } from 'mongodb';
import { MongoProjectionStore, type ProjectionDocumentRecord, type ProjectionLinkRecord } from '@redemeine/projection-runtime-store-mongodb';
import { createJoinedUsers, verifyOperatorWriteOnce, verifyWorkerApprovalRights, type JoinedAuthFixture, type PermissionRecord } from './realJoinedAuth';
const uri = process.env.REDEMEINE_MONGO_URI;
if (!uri) throw new Error('REDEMEINE_MONGO_URI required');
const root = new MongoClient(uri);
const name = `zz6h_${Date.now()}`;
const sourceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const cases: string[] = [];
function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

interface Scenario {
  readonly projectionName: string;
  readonly auth: JoinedAuthFixture;
  readonly links: Collection<Document & { _id: string }>;
  readonly documents: Collection<Document & { _id: string }>;
  readonly scopedId: string;
}

async function prepare(auth: JoinedAuthFixture, db: Db, projectionName: string): Promise<Scenario> {
  const links = db.collection<Document & { _id: string }>(`${projectionName}_links`);
  const documents = db.collection<Document & { _id: string }>(`${projectionName}_documents`);
  await documents.insertOne({ _id: 'target', state: { count: 0 } });
  const scopedId = [projectionName, 'g1', 'Order', 'one'].join('\0');
  const scope = `${db.databaseName}.${projectionName}`;
  assert(
    (await links.countDocuments()) === 0 && (await auth.workerDb.collection(`${projectionName}_dedupe`).countDocuments()) === 0,
    'Fresh link and progress collections required'
  );
  cases.push(`${scope}:new_link_progress_collections_empty_before_seed`);
  const marker = { _id: scope, approvedBy: 'operator' };
  const records = auth.operatorDb.collection<PermissionRecord>('joined_approvals');
  await records.insertOne(marker);
  await verifyOperatorWriteOnce(records, marker);
  await verifyWorkerApprovalRights(auth.workerDb.collection('joined_approvals'), scope);
  cases.push(`${scope}:operator_insert_only_worker_read_only_before_turn`);
  await links.insertOne({
    _id: scopedId,
    aggregateType: 'Order',
    aggregateId: 'one',
    targetDocId: 'target',
    createdAt: new Date().toISOString(),
    v2Revision: 0
  });
  assert((await links.countDocuments()) === 1, 'Only the scoped seed may exist');
  return { auth, projectionName, links, documents, scopedId };
}

function sourceCommit() {
  return {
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
  } as const;
}

async function commitSeededTarget(s: Scenario): Promise<void> {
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
    commit: sourceCommit(),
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
    'Seeded joined update did not reach existing target'
  );
  cases.push(`${db.databaseName}.${projectionName}:joined_target_updated_by_worker_store`);
}

async function verifyAfterTurn({ links, scopedId, auth, projectionName }: Scenario) {
  const removed = await links.updateOne({ _id: scopedId }, { $set: { targetDocId: null, v2Revision: 1 } });
  assert(removed.modifiedCount === 1, 'Expected the original scoped link');
  await links.insertOne({
    _id: [projectionName, 'g1', 'Order', 'new'].join('\u0000'),
    aggregateType: 'Order',
    aggregateId: 'new',
    targetDocId: 'target',
    createdAt: new Date().toISOString(),
    v2Revision: 0
  });
  const scope = `${auth.workerDb.databaseName}.${projectionName}`;
  await verifyWorkerApprovalRights(auth.workerDb.collection('joined_approvals'), scope);
  await verifyWorkerApprovalRights(auth.secondWorkerDb.collection('joined_approvals'), scope);
  cases.push(`${scope}:second_worker_read_only_after_turn_and_link_change`);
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
      const scenario = await prepare(auth, adminDb, projectionName);
      await commitSeededTarget(scenario);
      await verifyAfterTurn(scenario);
    }
  } finally {
    await cleanup(auth, adminDb);
  }
  console.log(
    JSON.stringify({
      gitSha: process.env.REDEMEINE_GIT_SHA,
      database: name,
      scope: 'mongo_joined_worker',
      mongoImage: process.env.REDEMEINE_MONGO_DIGEST,
      versions: { mongo: mongoVersion },
      auth: 'operator_insert_only_worker_approval_read_only_collection_scoped_roles',
      cases,
      mongoUsersAndDatabaseCleaned: true
    })
  );
}

await run();
