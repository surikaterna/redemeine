import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { type ProjectionSourceCommitStorePort } from '@redemeine/projection-runtime-core';
import { createMongoJoinedSourceCommitStore, type MongoProjectionChangesRecord, type ProjectionDedupeRecord, type ProjectionDocumentRecord,
  type ProjectionJoinMembershipRecord } from '@redemeine/projection-runtime-store-mongodb';
import type { Db, MongoClient } from 'mongodb';
import { coordinator, fixtureCoverage, fixtureOptions, fixtureRecording, joinedFixtureScope, orderId, routed, snapshot, type State, turn } from './joinMembershipFixture';
import { completed } from './joinMembershipScenarios';

const now = '2026-12-02T00:00:00.000Z';

function resources(db: Db, client: MongoClient) {
  const views = db.collection<ProjectionDocumentRecord<State>>('views');
  const changes = db.collection<MongoProjectionChangesRecord>('changes');
  const progress = db.collection<ProjectionDedupeRecord>('progress');
  const members = db.collection<ProjectionJoinMembershipRecord>('memberships');
  const bootstrap = () => createMongoJoinedSourceCommitStore<State>({
    scope: joinedFixtureScope,
    collection: views, joinMembershipCollection: members, linkCollection: db.collection('scalar'),
    dedupeCollection: progress, changeCollection: changes, mongoClient: client, now: () => now
  });
  const fence = () => db.collection<{ _id: string; token: string }>('_redemeine_join_document_fences').findOne({
    _id: createHash('sha256').update(views.namespace).digest('hex')
  });
  return { views, changes, progress, members, bootstrap, fence };
}

function interceptFirstWrite(store: ProjectionSourceCommitStorePort<State>, compatibility: boolean,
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

export async function runJoinedIncarnationRace(db: Db, client: MongoClient, mixed: boolean, recording: boolean, compatibility = false) {
  const ctx = resources(db, client);
  const { store, initialize } = ctx.bootstrap();
  await initialize();
  const bootstrap = coordinator(fixtureRecording(fixtureOptions(store), false));
  await completed(bootstrap, turn(randomUUID(), 0, 'A', [['direct']], 'Board'));
  if (mixed) await completed(bootstrap, turn(randomUUID(), 0, 'L', [['attach']], 'Board'));
  const source = randomUUID();
  const input = turn(source, 0, orderId, [[routed, { targets: ['A'] }]]);
  const { hooked, writes } = interceptFirstWrite(store, compatibility, async () => {
    const rival = ctx.bootstrap().store;
    await completed(coordinator(fixtureRecording(fixtureOptions(rival), false)), turn(randomUUID(), 0, 'A', [['direct']], 'Board'));
    const replacement = await ctx.views.findOne({ _id: 'A' });
    assert.equal(replacement?.v2Revision, 2);
    assert.deepEqual(replacement?.state.visits, ['direct', 'direct']);
    return ctx.fence();
  }, async (result, token) => {
    assert(result.status === 'rejected' && result.category === 'conflict' && result.retryable, JSON.stringify(result));
    assert.deepEqual(await ctx.fence(), token, 'rejected fallback must roll back its sidecar rotation');
    assert.deepEqual((await ctx.views.findOne({ _id: 'A' }))?.state.visits, ['direct', 'direct']);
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
  assert.deepEqual(current.targets.map(({ state }) => state?.visits),
    mixed ? [['direct', 'direct', 'routed'], ['root-attach', 'routed']] : [['direct', 'direct', 'routed']]);
  assert.equal(await ctx.changes.countDocuments(), Number(recording));
  console.log(JSON.stringify({ scenario: 'joined-authorized-rival', mixed, recording, compatibility, writes: writes(),
    attempts: result.definitions[0]?.outcome.attempts }));
}
