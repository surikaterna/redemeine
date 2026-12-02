import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { JOIN_MEMBERSHIP_FORMAT, joinMembershipKey, type ProjectionSourceCommitStorePort } from '@redemeine/projection-runtime-core';
import { MongoProjectionStore, type MongoProjectionChangesRecord, type ProjectionDedupeRecord, type ProjectionDocumentRecord,
  type ProjectionJoinMembershipRecord } from '@redemeine/projection-runtime-store-mongodb';
import type { Db, MongoClient } from 'mongodb';
import { coordinator, fixtureCoverage, fixtureOptions, fixtureRecording, orderId, routed, snapshot, type State, turn } from './joinMembershipFixture';
import { completed } from './joinMembershipScenarios';

const now = '2026-12-02T00:00:00.000Z';

function resources(db: Db, client: MongoClient) {
  const views = db.collection<ProjectionDocumentRecord<State>>('views');
  const changes = db.collection<MongoProjectionChangesRecord>('changes');
  const progress = db.collection<ProjectionDedupeRecord>('progress');
  const members = db.collection<ProjectionJoinMembershipRecord>('memberships');
  const store = () => new MongoProjectionStore<State>({
    collection: views, joinMembershipCollection: members, linkCollection: db.collection('scalar'),
    dedupeCollection: progress, changeCollection: changes, mongoClient: client
  });
  const fence = () => db.collection<{ _id: string; token: string }>('_redemeine_join_document_fences').findOne({
    _id: createHash('sha256').update(views.namespace).digest('hex')
  });
  return { views, changes, progress, members, store, fence };
}

function interceptFirstWrite(store: MongoProjectionStore<State>, compatibility: boolean,
  before: () => Promise<unknown>, after: (result: Awaited<ReturnType<ProjectionSourceCommitStorePort<State>['commitProjectionSourceCommit']>>,
    token: unknown) => Promise<void>) {
  let writes = 0;
  const hooked = new Proxy(store, { get(target, key) {
    if (compatibility && key === 'sourceCommitSnapshotCapability') return undefined;
    if (key === 'commitProjectionSourceCommit') return async (...args: Parameters<typeof store.commitProjectionSourceCommit>) => {
      if (++writes !== 1) return target.commitProjectionSourceCommit(...args);
      assert.equal(args[0].finalDocuments.find(({ targetDocumentId }) => targetDocumentId === 'A')?.expectedRevision, 1);
      const token = await before();
      const result = await target.commitProjectionSourceCommit(...args);
      await after(result, token);
      return result;
    };
    const value: unknown = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { hooked, writes: () => writes };
}

async function seed(ctx: ReturnType<typeof resources>, mixed: boolean) {
  await ctx.views.insertOne({ _id: 'A', state: { id: 'A', visits: ['old'] }, updatedAt: now, v2Revision: 1, v2WriteId: randomUUID() });
  if (!mixed) return;
  await ctx.views.insertOne({ _id: 'L', state: { id: 'L', visits: ['seed'] }, updatedAt: now });
  await ctx.members.insertOne({
    _id: joinMembershipKey('boards', 'set-generation', 'Order', orderId), format: JOIN_MEMBERSHIP_FORMAT,
    aggregateType: 'Order', aggregateId: orderId, targetDocumentIds: ['L'], revision: 0
  });
}

export async function runJoinedIncarnationRace(db: Db, client: MongoClient, mixed: boolean, recording: boolean, compatibility = false) {
  const ctx = resources(db, client);
  const store = ctx.store();
  await seed(ctx, mixed);
  await store.initializeProjectionSourceCommitStore();
  const source = randomUUID();
  const input = turn(source, 0, orderId, [[routed, { targets: ['A'] }]]);
  const { hooked, writes } = interceptFirstWrite(store, compatibility, async () => {
    const rival = ctx.store();
    await rival.delete('A');
    await completed(coordinator(fixtureRecording(fixtureOptions(rival), false)), turn(randomUUID(), 0, 'A', [['direct']], 'Board'));
    const replacement = await ctx.views.findOne({ _id: 'A' });
    assert.equal(replacement?.v2Revision, 1);
    assert.deepEqual(replacement?.state.visits, ['direct']);
    return ctx.fence();
  }, async (result, token) => {
    assert(result.status === 'rejected' && result.category === 'conflict' && result.retryable, JSON.stringify(result));
    assert.deepEqual(await ctx.fence(), token, 'rejected fallback must roll back its sidecar rotation');
    assert.deepEqual((await ctx.views.findOne({ _id: 'A' }))?.state.visits, ['direct']);
    assert.equal(await ctx.changes.countDocuments(), 0);
    assert.equal(await ctx.progress.countDocuments({ sourceId: source }), 0);
    assert.deepEqual((await ctx.members.findOne({ aggregateId: orderId }))?.targetDocumentIds, mixed ? ['L'] : undefined);
  });
  const options = fixtureRecording(fixtureOptions(hooked), recording);
  const result = await completed(coordinator(options), input);
  const current = await snapshot(store, source, mixed ? ['A', 'L'] : ['A']);
  assert.equal(writes(), 2);
  assert.equal(current.ownRecordSequence, 0);
  assert.equal(await fixtureCoverage(options, input), 0);
  assert.deepEqual(current.targets.map(({ state }) => state?.visits), mixed ? [['direct', 'routed'], ['seed', 'routed']] : [['direct', 'routed']]);
  assert.equal(await ctx.changes.countDocuments(), Number(recording));
  console.log(JSON.stringify({ scenario: 'joined-incarnation-aba', mixed, recording, compatibility, writes: writes(),
    attempts: result.definitions[0]?.outcome.attempts }));
}
