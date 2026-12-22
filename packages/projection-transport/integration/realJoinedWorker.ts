import { MongoClient, type Collection, type Db, type Document } from 'mongodb';
import { MongoProjectionStore, type ProjectionDocumentRecord, type ProjectionLinkRecord } from '@redemeine/projection-runtime-store-mongodb';
import { createJoinedUsers, verifyOperatorWriteOnce, verifyWorkerApprovalRights, type JoinedAuthFixture, type PermissionRecord } from './realJoinedAuth';
const uri = process.env.REDEMEINE_MONGO_URI;
if (!uri) throw new Error('REDEMEINE_MONGO_URI required');
const root = new MongoClient(uri);
const name = `zz6h_${Date.now()}`;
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
  const scopedId = 'Order:one';
  const scope = `${db.databaseName}.${projectionName}`;
  assert(
    (await links.countDocuments()) === 0 && (await auth.workerDb.collection(`${projectionName}_dedupe`).countDocuments()) === 0,
    'Fresh link and dedupe collections required'
  );
  cases.push(`${scope}:new_link_dedupe_collections_empty_before_seed`);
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
    createdAt: new Date().toISOString()
  });
  assert((await links.countDocuments()) === 1, 'Only the scoped seed may exist');
  return { auth, projectionName, links, documents, scopedId };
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
  const id = await store.resolveTarget('Order', 'one');
  assert(id === 'target', 'Missing seeded scalar link');
  const state = await store.load(id);
  assert(state?.count === 0, 'Missing seeded document');
  const checkpoint = { sequence: 1 };
  await store.commitAtomic({
    documents: [{ documentId: id, state: { count: state.count + 1 }, checkpoint }],
    cursorKey: 'cursor',
    cursor: checkpoint,
    links: [],
    dedupe: { upserts: [{ key: 'one', checkpoint }] }
  });
  assert((await store.getDedupeCheckpoint('one'))?.sequence === 1, 'Worker dedupe write missing');
  assert((await documents.findOne({ _id: id }))?.state?.count === 1, 'Worker update missing');
  cases.push(`${db.databaseName}.${projectionName}:scalar_target_updated_by_worker_store`);
}

async function verifyAfterTurn({ links, scopedId, auth, projectionName }: Scenario) {
  const removed = await links.updateOne({ _id: scopedId }, { $set: { targetDocId: null } });
  assert(removed.modifiedCount === 1, 'Expected the original scoped link');
  await links.insertOne({
    _id: 'Order:new',
    aggregateType: 'Order',
    aggregateId: 'new',
    targetDocId: 'target',
    createdAt: new Date().toISOString()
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
