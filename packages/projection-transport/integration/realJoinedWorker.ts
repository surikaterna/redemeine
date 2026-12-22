import { randomUUID } from 'node:crypto';
import { MongoClient, type Db, type Document } from 'mongodb';
import { projectionGreenfieldMemberKey, projectionGreenfieldCursorKey } from '@redemeine/projection-runtime-core';
import { MongoGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-mongodb';
import { createGreenfieldProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import { orderId, turn } from './joinMembershipFixture';
import { path, viewFixture } from './joinSeedFixture';
import { createJoinedUsers, verifyOperatorWriteOnce, verifyWorkerApprovalRights, type JoinedAuthFixture, type PermissionRecord } from './realJoinedAuth';
const uri = process.env.REDEMEINE_MONGO_URI;
if (!uri) throw new Error('REDEMEINE_MONGO_URI required');
const root = new MongoClient(uri);
const name = `zz6h_${Date.now()}`;
const cases: string[] = [];
function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

type Row = Document & { _id: string };

async function prepare(auth: JoinedAuthFixture, db: Db, generation: string) {
  const scope = `${db.databaseName}.${generation}`;
  const viewCollection = `${generation}_documents`;
  const engineCollection = `${generation}_engine`;
  const views = db.collection<Row>(viewCollection);
  const engine = db.collection<Row>(engineCollection);
  assert((await views.countDocuments()) === 0 && (await engine.countDocuments()) === 0, 'Fresh collections required');
  cases.push(`${scope}:unified_views_engine_empty_before_seed`);
  const marker = { _id: scope, approvedBy: 'operator' };
  const records = auth.operatorDb.collection<PermissionRecord>('joined_approvals');
  await records.insertOne(marker);
  await verifyOperatorWriteOnce(records, marker);
  await verifyWorkerApprovalRights(auth.workerDb.collection('joined_approvals'), scope);
  cases.push(`${scope}:operator_insert_only_worker_read_only_before_turn`);
  const { definition, reader } = viewFixture(async () => {
    throw new Error('Unexpected seed read');
  });
  const registration = { projectionName: definition.name, projectionGeneration: generation };
  const member = projectionGreenfieldMemberKey(registration, path);
  await views.insertOne({ _id: 'target', revision: 1, incarnation: randomUUID(), state: { total: 0, effects: [] } });
  await auth.operatorDb.collection<Row>(engineCollection).insertOne({ _id: member, kind: 'members', targetDocumentIds: ['target'] });
  assert((await engine.countDocuments()) === 1, 'Only the scoped seed may exist');
  const store = new MongoGreenfieldProjectionStore({
    client: auth.worker,
    database: db.databaseName,
    engineCollection,
    projections: [{ ...registration, directOnly: false, viewCollection }]
  });
  return { scope, registration, definition, reader, store, views, engine, member };
}

async function exerciseWorker(auth: JoinedAuthFixture, db: Db, generation: string) {
  const { scope, registration, definition, reader, store, views, engine, member } = await prepare(auth, db, generation);
  try {
    const { process } = createGreenfieldProjectionCommitCoordinator({ store, definitions: [{ definition, generation, joinSeedReaders: [reader] }] });
    const source = randomUUID();
    const cursor = { _id: projectionGreenfieldCursorKey(registration, 'target', source) };
    const delta = turn(source, 0, orderId, [['delta', { amount: 1 }]]);
    assert((await process(delta)).status === 'completed', 'Worker failed to apply delta');
    assert((await views.findOne({ _id: 'target' }))?.state.total === 1, 'Worker update missing');
    assert((await engine.findOne(cursor))?.sequence === 0, 'Worker progress missing');
    cases.push(`${scope}:unified_member_updated_with_own_progress`);
    assert((await process(turn(source, 1, orderId, [['unlink']]))).status === 'completed', 'Worker failed to unsubscribe');
    assert(!(await engine.findOne({ _id: member })), 'Membership not removed');
    assert((await engine.findOne(cursor))?.sequence === 1, 'Unsubscribe progress missing');
    await verifyWorkerApprovalRights(auth.workerDb.collection('joined_approvals'), scope);
    await verifyWorkerApprovalRights(auth.secondWorkerDb.collection('joined_approvals'), scope);
    cases.push(`${scope}:both_workers_read_only_after_unsubscribe`);
  } finally {
    await store.close();
  }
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
      await exerciseWorker(auth, adminDb, projectionName);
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
