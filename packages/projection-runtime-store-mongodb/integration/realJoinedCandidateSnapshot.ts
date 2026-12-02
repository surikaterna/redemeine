import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  captureProjectionSourceEvent, JOIN_MEMBERSHIP_FORMAT, joinMembershipKey, sealProjectionCaptureRequest,
  type CommitProjectionSourceCommitRequest, type ProjectionSourceCommitSnapshot
} from '@redemeine/projection-runtime-core';
import type { CommandFailedEvent, CommandStartedEvent, Db, Filter, FindOptions, MongoClient } from 'mongodb';
import { MongoProjectionStore, type MongoProjectionStoreOptions, type ProjectionDedupeRecord, type ProjectionDocumentRecord } from '../src';

type State = { visits: number };
type Request = CommitProjectionSourceCommitRequest<State>;
const now = '2026-12-02T00:00:00.000Z';

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function fixture(db: Db, mongoClient: MongoClient, scope: string) {
  const views = db.collection<ProjectionDocumentRecord<State>>(`${scope}_views`);
  const options = {
    collection: views, linkCollection: db.collection(`${scope}_scalar`), changeCollection: db.collection(`${scope}_changes`),
    joinMembershipCollection: db.collection(`${scope}_members`), dedupeCollection: db.collection(`${scope}_progress`), mongoClient
  } satisfies MongoProjectionStoreOptions<State>;
  return { options, views, store: new MongoProjectionStore<State>(options) };
}

function request(name: string, order: string, created: string, absent: string): Request {
  const sourceId = randomUUID();
  return {
    version: 1, mode: 'atomic-all', projectionName: name, projectionGeneration: 'v1',
    commit: { streamId: sourceId, commitId: randomUUID(), commitSequence: 4, events: [{
      aggregateType: 'Order', aggregateId: order, eventId: randomUUID(), eventIndex: 0,
      streamVersion: 4, type: 'Amended', timestamp: now, payload: {}
    }] },
    finalDocuments: [{ targetDocumentId: created, expectedRevision: null, finalDocument: { visits: 1 } }], stagedLinks: [],
    joinMembershipFences: [{ aggregateType: 'Order', aggregateId: order, expectedRevision: null, targetDocumentIds: [] }],
    absentCandidateDocumentIds: [absent],
    progress: { strategy: 'own_record', source: { sourceId, expectedSequence: null, baselineSequence: 3, finalSequence: 4 } }
  };
}

function load(store: MongoProjectionStore<State>, plan: Request, events: string[], recording = false) {
  const { projectionName, projectionGeneration, commit } = plan;
  return store.loadProjectionSourceCommitSnapshot({
    projectionName, projectionGeneration, sourceId: commit.streamId, progressStrategy: 'own_record',
    links: [{ aggregateType: 'Order', aggregateId: commit.events[0].aggregateId }], targetDocumentIds: [],
    joinMembership: 'set-v1', prepareSourceCommit: true,
    joinedTargetDiscovery: { eventTargetDocumentIds: events, commitSequence: commit.commitSequence },
    ...(recording ? { changeIdentity: { sourceId: commit.streamId, commitId: commit.commitId, commitSequence: commit.commitSequence,
      collection: 'views' } } : {})
  });
}

function seal(plan: Request, snapshot: ProjectionSourceCommitSnapshot<State>, recording: boolean): Request {
  const targetDocumentId = plan.finalDocuments[0]!.targetDocumentId;
  const change = captureProjectionSourceEvent({ visits: 0 }, plan.commit.events[0], (draft) => { draft.visits++; }, true,
    { snapshot, targetId: targetDocumentId });
  assert(change.transition);
  return sealProjectionCaptureRequest({ ...plan,
    finalDocuments: [{ targetDocumentId, expectedRevision: null, finalDocument: change.state,
      statePatch: { kind: 'ordered', transitions: [change.transition] } }],
    ...(recording ? { additionalWrites: [{ kind: 'projection_changes', collection: 'views',
      targets: [{ targetDocumentId, transitions: [change.transition] }] }] } : {})
  });
}

async function checkDiscoveryRetry(db: Db, client: MongoClient): Promise<void> {
  const plan = request('discovery_retry', 'amended', 'C', 'D');
  const { store, options, views } = fixture(db, client, plan.projectionName);
  await store.initializeProjectionSourceCommitStore();
  await options.joinMembershipCollection.insertOne({
    _id: joinMembershipKey(plan.projectionName, 'v1', 'Order', 'amended'), format: JOIN_MEMBERSHIP_FORMAT,
    aggregateType: 'Order', aggregateId: 'amended', targetDocumentIds: ['A', 'B'], revision: 1
  });
  await views.insertMany(['A', 'B'].map((_id) => ({ _id, state: { visits: 1 }, updatedAt: now, v2Revision: 1, v2WriteId: randomUUID() })));
  const commands: CommandStartedEvent[] = [];
  const record = (command: CommandStartedEvent) => commands.push(command);
  await db.admin().command({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: {
    failCommands: ['find'], errorCode: 112, errorLabels: ['TransientTransactionError']
  } });
  client.on('commandStarted', record);
  try {
    const snapshot = await load(store, plan, ['A', 'C', 'D']);
    assert.deepEqual(snapshot.targets.map(({ targetDocumentId, revision }) => [targetDocumentId, revision]),
      [['A', 1], ['B', 1], ['C', null], ['D', null]]);
    const attempts = commands.filter(({ command }) => command.startTransaction);
    assert.equal(attempts.length, 2, 'driver retried the read transaction');
    const succeeded = commands.filter(({ command }) => command.txnNumber?.equals(attempts[1]!.command.txnNumber));
    assert.deepEqual(succeeded.map(({ commandName, command }) => command[commandName] === 1 ? commandName : command[commandName]),
      ['discovery_retry_members', 'discovery_retry_progress', 'discovery_retry_views', 'commitTransaction']);
  } finally {
    client.off('commandStarted', record);
  }
}

async function checkCoherentDiscovery(db: Db, client: MongoClient) {
  const plan = request('coherent', 'amended', 'C', 'D');
  const { store, options, views } = fixture(db, client, plan.projectionName);
  const membershipId = joinMembershipKey('coherent', 'v1', 'Order', 'amended');
  await options.joinMembershipCollection.insertOne({
    _id: membershipId, format: JOIN_MEMBERSHIP_FORMAT, aggregateType: 'Order', aggregateId: 'amended',
    targetDocumentIds: ['A', 'B'], revision: 1
  });
  // Keep the collection catalog stable; older MongoDB versions can retry on concurrent collection creation.
  await views.insertMany(['A', 'B'].map((_id) => ({ _id, state: { visits: 1 }, updatedAt: now, v2Revision: 1, v2WriteId: randomUUID() })));
  let armed = false;
  const dedupeCollection = new Proxy(options.dedupeCollection, { get(target, prop) {
    if (prop === 'findOne') return async (query: Filter<ProjectionDedupeRecord>, findOptions: FindOptions<ProjectionDedupeRecord>) => {
      if (armed) {
        armed = false;
        await options.joinMembershipCollection.updateOne({ _id: membershipId }, { $set: { targetDocumentIds: ['A', 'C'], revision: 2 } });
        await views.insertOne({ _id: 'C', state: { visits: 1 }, updatedAt: now, v2Revision: 1, v2WriteId: randomUUID() });
      }
      return target.findOne(query, findOptions);
    };
    const value: unknown = Reflect.get(target, prop, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const hooked = new MongoProjectionStore({ ...options, dedupeCollection });
  await hooked.initializeProjectionSourceCommitStore();
  armed = true;
  const snapshot = await load(hooked, plan, ['A', 'C']);
  assert.deepEqual(snapshot.joinMemberships?.[0]?.targetDocumentIds, ['A', 'B']);
  assert.deepEqual(snapshot.targets.map(({ targetDocumentId, revision }) => [targetDocumentId, revision]), [['A', 1], ['B', 1], ['C', null]]);
  const next = await load(store, plan, ['A', 'C']);
  assert.deepEqual(next.joinMemberships?.[0]?.targetDocumentIds, ['A', 'C']);
  assert.deepEqual(next.targets.map(({ targetDocumentId, revision }) => [targetDocumentId, revision]), [['A', 1], ['C', 1]]);
}

function blockAfterCandidateDelete(options: MongoProjectionStoreOptions<State>) {
  const deleted = signal();
  const resume = signal();
  const collection = options.collection;
  const proxy = new Proxy(collection, { get(target, prop) {
    if (prop === 'bulkWrite') return async (...args: Parameters<typeof collection.bulkWrite>) => {
      const result = await target.bulkWrite(...args);
      if (args[0].some((op) => 'deleteMany' in op)) {
        deleted.resolve();
        await resume.promise;
      }
      return result;
    };
    const value: unknown = Reflect.get(target, prop, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { store: new MongoProjectionStore({ ...options, collection: proxy }), deleted: deleted.promise, resume: resume.resolve };
}

async function observeSkewRace(ctx: ReturnType<typeof fixture>, client: MongoClient, a: Request, b: Request, recording: boolean) {
  const first = blockAfterCandidateDelete(ctx.options);
  await first.store.initializeProjectionSourceCommitStore();
  const aView = await load(first.store, a, ['A', 'B'], recording);
  const bView = await load(ctx.store, b, ['A', 'B'], recording);
  assert(aView.targets.every(({ revision }) => revision === null) && bView.targets.every(({ revision }) => revision === null));
  const conflict = signal();
  const commands: unknown[] = [];
  const note = (event: CommandStartedEvent) => commands.push([event.commandName, event.command.txnNumber?.toString(),
    event.command[event.commandName], event.command.documents?.map(({ _id }: { _id: string }) => _id), event.command.updates?.map(({ q }: { q: unknown }) => q)]);
  const observeConflict = ({ failure }: CommandFailedEvent) => {
    if ('code' in failure && failure.code === 112) conflict.resolve();
  };
  const writeA = first.store.commitProjectionSourceCommit(seal(a, aView, recording), aView);
  let writeB: ReturnType<typeof first.store.commitProjectionSourceCommit> | undefined;
  client.on('commandFailed', observeConflict);
  client.on('commandStarted', note);
  try {
    await Promise.race([first.deleted, writeA.then((result) => assert.fail(`Fence not reached: ${JSON.stringify(result)}`))]);
    // Omit the prepared snapshot on this side to exercise the full write fallback as well.
    writeB = ctx.store.commitProjectionSourceCommit(seal(b, bView, recording));
    await Promise.race([
      conflict.promise,
      delay(5_000, undefined, { ref: false }).then(() => assert.fail('Concurrent writer did not contend on the deleted key')),
      writeB
    ]);
  } finally {
    first.resume();
    await Promise.allSettled([writeA, writeB]);
    client.off('commandFailed', observeConflict);
    client.off('commandStarted', note);
  }
  return { writeA: await writeA, writeB: await writeB, commands };
}

async function checkWriteSkew(db: Db, client: MongoClient, recording: boolean) {
  const name = `skew_${recording}`;
  const ctx = fixture(db, client, name);
  // Both writers must contend on document keys, not on implicit collection creation.
  await Promise.all([ctx.views, ctx.options.joinMembershipCollection, ctx.options.changeCollection]
    .map(({ collectionName }) => db.createCollection(collectionName)));
  const a = request(name, 'left', 'A', 'B');
  const b = request(name, 'right', 'B', 'A');
  const { writeA, writeB, commands } = await observeSkewRace(ctx, client, a, b, recording);
  const [winner, loser, winningPlan] = writeA.status === 'committed' ? [writeA, writeB, a] : [writeB, writeA, b];
  assert.equal(winner.status, 'committed', JSON.stringify({ winner, loser, commands }));
  assert(loser?.status === 'rejected' && loser.category === 'conflict' && loser.retryable, JSON.stringify(loser));
  assert.deepEqual(await ctx.views.distinct('_id'), [winningPlan.finalDocuments[0]?.targetDocumentId]);
  assert.deepEqual(await ctx.options.joinMembershipCollection.distinct('aggregateId'), [winningPlan.commit.events[0].aggregateId]);
  assert.equal((await ctx.options.dedupeCollection.findOne({ sourceId: winningPlan.commit.streamId }))?.acceptedBaselineSequence, 3);
  assert.equal(await ctx.options.dedupeCollection.countDocuments(), 1);
  assert.equal(await ctx.options.changeCollection.countDocuments(), Number(recording));
  const replay = await load(ctx.store, winningPlan, ['A', 'B'], recording);
  assert.deepEqual(replay.targets, [], 'covered discovery should not load candidate documents');
  assert.equal(replay.ownRecordSequence, 4);
  assert.equal(replay.changeReceipt, recording ? 'committed' : undefined);
  return { recording, prepared: writeA.status, fallback: writeB?.status, commands: commands.length };
}

async function checkCandidateAppears(db: Db, client: MongoClient, recording: boolean) {
  const plan = request(`candidate_appears_${recording}`, 'left', 'A', 'B');
  const { store, options, views } = fixture(db, client, plan.projectionName);
  const stale = await load(store, plan, ['A', 'B'], recording);
  // A rival which didn't route on a negative candidate need not have used any other shared fence.
  await views.insertOne({ _id: 'B', state: { visits: 42 }, updatedAt: now, v2Revision: 1, v2WriteId: randomUUID() });
  const rejected = await store.commitProjectionSourceCommit(seal(plan, stale, recording), stale);
  assert(rejected.status === 'rejected' && rejected.category === 'conflict' && rejected.retryable, JSON.stringify(rejected));
  assert.deepEqual(await views.distinct('_id'), ['B']);
  assert.equal(await options.joinMembershipCollection.countDocuments(), 0, 'absent membership fence must roll back');
  assert.equal(await options.dedupeCollection.countDocuments(), 0, 'no stale progress');
  assert.equal(await options.changeCollection.countDocuments(), 0, 'no stale replay receipt');
  const fresh = await load(store, plan, ['A', 'B'], recording);
  assert.equal(fresh.targets.find(({ targetDocumentId }) => targetDocumentId === 'B')?.state?.visits, 42);
}

export async function checkRealJoinedCandidateSnapshots(db: Db, client: MongoClient) {
  await checkDiscoveryRetry(db, client);
  await checkCoherentDiscovery(db, client);
  await checkCandidateAppears(db, client, false);
  await checkCandidateAppears(db, client, true);
  return { discoveryRetry: 'passed', coherentInterleavedDiscovery: 'passed', staleAbsence: 'passed', preparedVsFallbackNegativeWriteSkew: [
    await checkWriteSkew(db, client, false), await checkWriteSkew(db, client, true)
  ] };
}
