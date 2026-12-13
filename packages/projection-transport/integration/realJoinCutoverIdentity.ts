import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BSON, type CommandStartedEvent, type CommandSucceededEvent, type Db, type MongoClient } from 'mongodb';
import { createProjectionDispatchBindingProof } from '@redemeine/projection-runtime-core';
import { approvalDigest, type JoinedApproval } from '../src';
import { coordinator, orderId, path, routed, turn } from './joinMembershipFixture';
import { completed } from './joinMembershipScenarios';
import { nativeJoinedInventory } from './nativeJoinedApprovalFixture';
import { joinBindingConfiguration, seedJoinBinding } from './realJoinBinding';
import { seedCutover } from './realJoinMembershipCutover';

export function observeReads(client: MongoClient, db: Db, collections: readonly string[]) {
  const pending = new Map<number, string>();
  const counts = new Map<string, { commands: number; docs: number; bsonBytes: number }>();
  const started = ({ databaseName, command, requestId }: CommandStartedEvent) => {
    const name: unknown = command.find ?? command.collection;
    if (databaseName === db.databaseName && typeof name === 'string' && collections.includes(name)) pending.set(requestId, name);
  };
  const succeeded = ({ reply, requestId }: CommandSucceededEvent) => {
    const name = pending.get(requestId);
    if (!name) return;
    pending.delete(requestId);
    const { cursor } = reply as { cursor?: { firstBatch?: BSON.Document[]; nextBatch?: BSON.Document[] } };
    const batch = cursor?.firstBatch ?? cursor?.nextBatch ?? [];
    const stats = counts.get(name) ?? { commands: 0, docs: 0, bsonBytes: 0 };
    stats.commands += 1;
    stats.docs += batch.length;
    for (const row of batch) stats.bsonBytes += BSON.calculateObjectSize(row);
    counts.set(name, stats);
  };
  client.on('commandStarted', started);
  client.on('commandSucceeded', succeeded);
  return { measure: async (work: () => Promise<unknown>) => {
    counts.clear();
    pending.clear();
    await work();
    return Object.fromEntries([...counts].map(([name, stats]) => [name, { ...stats }]));
  }, close() {
    client.off('commandStarted', started);
    client.off('commandSucceeded', succeeded);
  } };
}

function nativeApproval(setup: Awaited<ReturnType<typeof seedCutover>>): JoinedApproval {
  const inventory = nativeJoinedInventory({ ...setup.scope, links: setup.members, documents: setup.docs });
  const { queueId, manifestId, registryGeneration } = setup.registry;
  const template = { _id: `joined_approval:${queueId}`, kind: 'joined_approval' as const, queueBindingId: queueId, manifestId,
    registryGeneration, approvalNamespace: setup.joinedApprovals.namespace, transportNamespace: setup.collection.namespace,
    approvedBy: 'integration-operator', approvedAt: new Date().toISOString(), inventories: [inventory] };
  return { ...template, digest: approvalDigest(template) };
}

async function assertRejectsChangedIdentity(setup: Awaited<ReturnType<typeof seedCutover>>, db: Db, source: string, approval: JoinedApproval) {
  const check = () => setup.makeTransport().verifyJoinedCutover(setup.registry.queueId, source);
  await setup.joinedApprovals.updateOne({ _id: approval._id }, { $set: { digest: `sha256:${'a'.repeat(64)}` } });
  await assert.rejects(check, /approval identity/);
  await setup.joinedApprovals.updateOne({ _id: approval._id }, { $set: { digest: approval.digest } });
  await assert.rejects(() => setup.makeTransport(db.collection('wrong')).verifyJoinedCutover(setup.registry.queueId, source), /approval identity/);
  const adoption = `joined_adoption:${setup.registry.queueId}`;
  await setup.collection.updateOne({ _id: adoption }, { $set: { registryGeneration: 'wrong' } });
  await assert.rejects(check, /adoption conflict/);
  await setup.collection.updateOne({ _id: adoption }, { $set: { registryGeneration: setup.registry.registryGeneration } });
  await check();
}

export async function runLargeCutoverIdentity(db: Db, client: MongoClient) {
  const source = randomUUID();
  const setup = await seedCutover(db, client, source);
  const { registry, transport, makeTransport, joinedApprovals } = setup;
  const approval = nativeApproval(setup);
  const approvalBsonBytes = BSON.calculateObjectSize(approval);
  const importPayload = [{ ...path, targetDocumentIds: Array.from({ length: 15 }, (_, i) => `${i}${'x'.repeat(1 << 20)}`) }];
  await joinedApprovals.insertOne(approval);
  const input = turn(source, 1, orderId, [[routed, { targets: 'A', to: 'A' }]]);
  const proof = createProjectionDispatchBindingProof(registry);
  const admit = (store = transport) => store.admitForDispatch(input, registry.queueId, proof);
  const monitor = observeReads(client, db, ['approvals', 'memberships', 'views']);
  try {
    const first = await monitor.measure(admit);
    assert.deepEqual(first.approvals, { commands: 2, docs: 2, bsonBytes: approvalBsonBytes * 2 });
    assert.deepEqual(first.memberships, { commands: 1, docs: 0, bsonBytes: 0 });
    assert.deepEqual(first.views, { commands: 1, docs: 0, bsonBytes: 0 });
    const steady = await monitor.measure(admit);
    assert.deepEqual(Object.keys(steady), ['approvals']);
    assert.equal(steady.approvals?.commands, 1);
    assert(steady.approvals.bsonBytes < 1024);
    await completed(coordinator({ ...setup.fixture, queueBindingId: registry.queueId, manifest: registry, sourceOrder: transport }), input);
    const restart = await monitor.measure(() => admit(makeTransport()));
    assert.deepEqual(restart, steady);
    await joinedApprovals.updateOne({ _id: approval._id }, { $set: { 'inventories.0.expectedSets': importPayload } });
    const rejected = await monitor.measure(() => assert.rejects(admit, /approval identity/));
    assert.equal(rejected.approvals?.commands, 1);
    assert.equal(rejected.approvals.docs, 1);
    assert(rejected.approvals.bsonBytes <= steady.approvals.bsonBytes, 'A large malformed inventory must not widen the wire read');
    await joinedApprovals.replaceOne({ _id: approval._id }, approval);
    await assertRejectsChangedIdentity(setup, db, source, approval);
    console.log(JSON.stringify({ scenario: 'native-cutover-identity', approvalBsonBytes, first, steady, restart, rejected }));
  } finally {
    monitor.close();
  }
}

export async function runScalarCutoverTargetPresence(db: Db, client: MongoClient) {
  const source = randomUUID();
  const { manifest } = joinBindingConfiguration(false, true, source);
  const { docs, sourceOrder, collection } = await seedJoinBinding(db, client, false, manifest, source, false, true);
  const verify = () => sourceOrder.verifyJoinedCutover(manifest.queueId, source);
  const adoption = () => collection.findOne({ _id: `joined_adoption:${manifest.queueId}` });
  await docs.updateOne({ _id: 'A' }, { $unset: { state: '' } });
  await assert.rejects(verify, /target document missing or tombstoned/);
  for (const marker of ['deleted', 'tombstone']) {
    await docs.updateOne({ _id: 'A' }, { $set: { state: null, [marker]: true } });
    await assert.rejects(verify, /target document missing or tombstoned/);
    await docs.updateOne({ _id: 'A' }, { $unset: { [marker]: '' } });
  }
  assert.equal(await adoption(), null);
  const bodyBytes = 4 * 1024 * 1024;
  await docs.updateOne({ _id: 'B' }, { $set: { state: { body: 'x'.repeat(bodyBytes) } } });
  const monitor = observeReads(client, db, ['views']);
  try {
    const reads = await monitor.measure(verify);
    assert(await adoption());
    assert.equal(reads.views?.docs, 1);
    assert(reads.views.bsonBytes < 128);
    console.log(JSON.stringify({ scenario: 'scalar-cutover-target-presence', reads }));
  } finally {
    monitor.close();
  }
}
