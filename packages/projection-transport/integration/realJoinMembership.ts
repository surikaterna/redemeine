import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { MongoClient, type CommandStartedEvent, type Db } from 'mongodb';
import { joinMembershipKey } from '@redemeine/projection-runtime-core';
import {
  createMongoJoinedSourceCommitStore,
  type MongoProjectionChangesRecord,
  type ProjectionDocumentRecord,
  type ProjectionJoinMembershipRecord
} from '@redemeine/projection-runtime-store-mongodb';
import { joinedFixtureScope, orderId, path, type State, snapshot, turn } from './joinMembershipFixture';
import { applyFixtureTurn, witnessFixtureTurn } from './witnessFixtureTurn';
import { runJoinMembershipCutover } from './realJoinMembershipCutover';
import { runJoinBinding } from './realJoinBinding';
import { runJoinInvalidRows } from './realJoinInvalidRows';
import { runScalarBindingOrder } from './realScalarBindingOrder';
import { runScalarCutoverTargetPresence, runLargeCutoverIdentity } from './realJoinCutoverIdentity';
import { runJoinApprovalCollation } from './realJoinApprovalCollation';
import { runFenceWriteBudget } from './joinFenceWriteBudget';
import { runSetCollationCutover } from './realJoinResourceCollation';

function mongoResources(db: Db, client: MongoClient) {
  const collection = db.collection<ProjectionDocumentRecord<State>>('views');
  const joinMembershipCollection = db.collection<ProjectionJoinMembershipRecord>('memberships');
  const changeCollection = db.collection<MongoProjectionChangesRecord>('changes');
  const bootstrap = createMongoJoinedSourceCommitStore({
    scope: joinedFixtureScope,
    collection,
    joinMembershipCollection,
    changeCollection,
    mongoClient: client,
    linkCollection: db.collection('scalar'),
    dedupeCollection: db.collection('progress')
  });
  return { bootstrap, collection, joinMembershipCollection, changeCollection };
}

function membershipWrite(source: string) {
  const commit = turn(source, 0, orderId, [['ordinary']]);
  const finalDocument = { id: 'A', visits: ['ordinary'] };
  const transitions = [
    {
      eventIndex: 0,
      eventId: commit.events[0].eventId,
      changeType: 'create' as const,
      patch: [{ op: 'add' as const, path: '', value: finalDocument }]
    }
  ];
  return {
    ...joinedFixtureScope,
    version: 1,
    mode: 'atomic-all',
    commit,
    stagedLinks: [],
    finalDocuments: [{ targetDocumentId: 'A', expectedRevision: null, finalDocument }],
    joinMembershipFences: [{ ...path, expectedRevision: 1, targetDocumentIds: ['A'] }],
    progress: { strategy: 'own_record', source: { sourceId: source, expectedSequence: null, finalSequence: 0 } },
    additionalWrites: [{ kind: 'projection_changes', collection: 'join-changes', targets: [{ targetDocumentId: 'A', transitions }] }]
  } as const;
}

async function checkCandidateAbsences(db: Db, client: MongoClient, commands: CommandStartedEvent[]) {
  const {
    bootstrap: { store }
  } = mongoResources(db, client);
  const guarded = {
    ...membershipWrite(randomUUID()),
    joinMembershipFences: [{ ...path, expectedRevision: null, targetDocumentIds: ['A'] }],
    absentCandidateDocumentIds: ['a']
  };
  const original = await witnessFixtureTurn(store, guarded);
  assert(original.joinedCommitReadId);
  const witnessed = { ...guarded, mode: 'atomic-all-joined-witnessed' as const, joinedCommitReadId: original.joinedCommitReadId };
  commands.length = 0;
  for (const ids of ['a', { 0: 'a', length: 1 }, null, [], ['a', 'a'], ['A']]) {
    const malformed = await store.commitProjectionSourceCommit({ ...witnessed, absentCandidateDocumentIds: ids as string[] }, original);
    assert(malformed.status === 'rejected' && malformed.category === 'terminal' && /candidate absence fence/.test(malformed.reason));
  }
  const unobserved = await store.commitProjectionSourceCommit({ ...witnessed, absentCandidateDocumentIds: ['unobserved'] }, original);
  assert(unobserved.status === 'rejected' && unobserved.category === 'terminal' && /original snapshot/.test(unobserved.reason));
  assert.equal(commands.length, 0);
  assert.equal((await store.commitProjectionSourceCommit(witnessed, original)).status, 'committed');
}

async function runRollback(db: Db, client: MongoClient, commands: CommandStartedEvent[]) {
  const { bootstrap, collection, joinMembershipCollection, changeCollection } = mongoResources(db, client);
  await db.createCollection('changes', { validator: { _id: '__reject_source_turn__' } });
  await db.createCollection('memberships');
  const { store, initialize } = bootstrap;
  await initialize();
  const _id = joinMembershipKey(joinedFixtureScope.projectionName, joinedFixtureScope.projectionGeneration, path.aggregateType, orderId);
  const empty = { _id, ...path, format: 'set-v1' as const, revision: 1, targetDocumentIds: [] };
  await joinMembershipCollection.insertOne(empty);
  const source = randomUUID();
  const request = membershipWrite(source);
  commands.length = 0;
  const result = await applyFixtureTurn(store, request);
  assert.equal(result.status, 'rejected');
  assert.match(result.reason, /121/);
  const attemptCommands = commands.filter((command) => command.databaseName === db.databaseName);
  const keys = attemptCommands.map(({ command }) => command.update ?? command.insert ?? command.find);
  assert(keys.includes('progress') && keys.includes('changes'));
  for (const name of ['views', 'memberships']) {
    const writes = attemptCommands.filter(({ command }) => command.update === name);
    assert(writes.length);
    assert(writes.every(({ command }) => command.updates.every((op: { collation?: { locale?: string } }) => op.collation?.locale === 'simple')));
  }
  assert(commands.some(({ commandName }) => commandName === 'abortTransaction'));
  assert.equal(await collection.countDocuments(), 0);
  assert.deepEqual(await joinMembershipCollection.find().toArray(), [empty]);
  assert.equal(await changeCollection.countDocuments(), 0);
  assert.equal((await snapshot(store, source)).ownRecordSequence, null);
  await db.command({ collMod: 'changes', validator: {} });
  assert.equal((await applyFixtureTurn(store, request)).status, 'committed');
  const saved = await snapshot(store, source, ['A', 'a']);
  assert.deepEqual(
    saved.targets.map(({ state }) => state?.visits),
    [['ordinary'], undefined]
  );
  assert.deepEqual(saved.joinMemberships?.[0]?.targetDocumentIds, ['A']);
  assert.equal(saved.ownRecordSequence, 0);
  assert.equal(await changeCollection.countDocuments(), 1);
}

async function main() {
  const uri = process.env.REDEMEINE_MONGO_URI;
  if (!uri) throw new Error('REDEMEINE_MONGO_URI required (replica set).');
  const commands: CommandStartedEvent[] = [];
  const client = new MongoClient(uri, { monitorCommands: true });
  client.on('commandStarted', (command) => commands.push(command));
  const dbs: Db[] = [];
  const evidence = process.env.REDEMEINE_MEMBERSHIP_EVIDENCE_PATH;
  let mongoVersion: unknown;
  const bindingChecks = [];
  const db = () => {
    const value = client.db(`aan1_${randomUUID().replaceAll('-', '')}`);
    dbs.push(value);
    return value;
  };
  try {
    await runRollback(db(), client, commands);
    await checkCandidateAbsences(db(), client, commands);
    await runScalarBindingOrder(db(), client);
    await runJoinMembershipCutover(db(), client);
    for (const collated of ['views', 'memberships', 'neither'] as const) await runSetCollationCutover(db(), client, commands, collated);
    for (const prepared of [false, true]) {
      await runFenceWriteBudget(mongoResources(db(), client).bootstrap.store, prepared, commands);
    }
    await runLargeCutoverIdentity(db(), client);
    for (const insensitive of [false, true]) await runJoinApprovalCollation(db(), client, commands, insensitive);
    await runScalarCutoverTargetPresence(db(), client);
    for (const boundSet of [true, false]) {
      for (const recording of [true, false]) bindingChecks.push(await runJoinBinding(db(), client, boundSet, recording));
    }
    await runJoinInvalidRows(db(), client);
    if (evidence) mongoVersion = (await client.db('admin').command({ buildInfo: 1 })).version;
    console.log('Join membership scenarios passed on replica-set MongoDB.');
  } finally {
    for (const database of dbs) assert(await database.dropDatabase());
    const remaining = await client.db('admin').admin().listDatabases();
    assert(!remaining.databases.some(({ name }) => dbs.some((database) => database.databaseName === name)));
    await client.close();
  }
  if (evidence) {
    assert(process.env.REDEMEINE_GIT_SHA && process.env.REDEMEINE_EXPECTED_MONGO_VERSION);
    assert.equal(mongoVersion, process.env.REDEMEINE_EXPECTED_MONGO_VERSION);
    await writeFile(
      evidence,
      JSON.stringify({
        gitSha: process.env.REDEMEINE_GIT_SHA,
        logicalCleanupVerified: true,
        mongo: mongoVersion,
        fenceBudgets: ['mongo'],
        rollback: true,
        bindingChecks,
        cutover: true
      }),
      { flag: 'wx' }
    );
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
