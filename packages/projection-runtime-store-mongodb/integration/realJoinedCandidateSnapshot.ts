import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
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

function fixture<TState = State>(db: Db, mongoClient: MongoClient, scope: string) {
  const views = db.collection<ProjectionDocumentRecord<TState>>(`${scope}_views`);
  const options = {
    collection: views, linkCollection: db.collection(`${scope}_scalar`), changeCollection: db.collection(`${scope}_changes`),
    joinMembershipCollection: db.collection(`${scope}_members`), dedupeCollection: db.collection(`${scope}_progress`),
    mongoClient, now: () => now
  } satisfies MongoProjectionStoreOptions<TState>;
  return { options, views, store: new MongoProjectionStore<TState>(options) };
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

function load(store: MongoProjectionStore<State>, plan: Request, events: string[], recording = false, prepared = true) {
  const { projectionName, projectionGeneration, commit } = plan;
  return store.loadProjectionSourceCommitSnapshot({
    projectionName, projectionGeneration, sourceId: commit.streamId, progressStrategy: 'own_record',
    links: [{ aggregateType: 'Order', aggregateId: commit.events[0].aggregateId }],
    joinMembership: 'set-v1',
    ...(prepared ? { targetDocumentIds: [], prepareSourceCommit: true,
      joinedTargetDiscovery: { eventTargetDocumentIds: events, commitSequence: commit.commitSequence } } : { targetDocumentIds: events }),
    ...(recording ? { changeIdentity: { sourceId: commit.streamId, commitId: commit.commitId, commitSequence: commit.commitSequence,
      collection: 'views' } } : {})
  });
}

function seal(plan: Request, snapshot: ProjectionSourceCommitSnapshot<State>, recording: boolean): Request {
  const targetDocumentId = plan.finalDocuments[0]!.targetDocumentId;
  const prior = snapshot.targets.find((target) => target.targetDocumentId === targetDocumentId);
  assert(prior);
  const change = captureProjectionSourceEvent(prior.state ?? { visits: 0 }, plan.commit.events[0], (draft) => { draft.visits++; }, prior.revision === null,
    { snapshot, targetId: targetDocumentId });
  assert(change.transition);
  return sealProjectionCaptureRequest({ ...plan,
    finalDocuments: [{ targetDocumentId, expectedRevision: prior.revision, finalDocument: change.state,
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

function blockAfterCandidateRead(options: MongoProjectionStoreOptions<State>) {
  const checked = signal();
  const resume = signal();
  const collection = options.collection;
  const proxy = new Proxy(collection, { get(target, prop) {
    if (prop === 'find') return (query: Filter<ProjectionDocumentRecord<State>>, findOptions: FindOptions<ProjectionDocumentRecord<State>>) => {
      const cursor = target.find!(query, findOptions);
      if (!findOptions?.projection?._id) return cursor;
      return new Proxy(cursor, { get(inner, cursorProp) {
        if (cursorProp !== 'toArray') return Reflect.get(inner, cursorProp, inner) as unknown;
        return async () => {
          const result = await inner.toArray();
          checked.resolve();
          await resume.promise;
          return result;
        };
      } });
    };
    const value: unknown = Reflect.get(target, prop, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { store: new MongoProjectionStore({ ...options, collection: proxy }), checked: checked.promise, resume: resume.resolve };
}

async function observeSkewRace(ctx: ReturnType<typeof fixture<State>>, client: MongoClient, a: Request, b: Request, recording: boolean) {
  const first = blockAfterCandidateRead(ctx.options);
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
    await Promise.race([first.checked, writeA.then((result) => assert.fail(`Fence not reached: ${JSON.stringify(result)}`))]);
    // Omit the prepared snapshot on this side to exercise the full write fallback as well.
    writeB = ctx.store.commitProjectionSourceCommit(seal(b, bView, recording));
    await Promise.race([
      conflict.promise,
      delay(5_000, undefined, { ref: false }).then(() => assert.fail('Concurrent writer did not contend on the joined document fence')),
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
  // Both writers must contend on the common fence, not on implicit collection creation.
  await Promise.all([ctx.views, ctx.options.joinMembershipCollection, ctx.options.changeCollection]
    .map(({ collectionName }) => db.createCollection(collectionName)));
  await ctx.store.save('seed', { visits: 50 }, { sequence: 0 });
  await ctx.store.delete('seed');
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
  const copied = await store.commitProjectionSourceCommit(seal(plan, stale, recording), structuredClone(stale));
  assert(copied.status === 'rejected' && copied.category === 'terminal' && /original snapshot/.test(copied.reason), JSON.stringify(copied));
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

async function checkCandidateReplaced(db: Db, client: MongoClient, recording: boolean) {
  const plan = request(`candidate_replaced_${recording}`, 'left', 'A', 'B');
  const { store, options, views } = fixture(db, client, plan.projectionName);
  const rival = fixture(db, client, plan.projectionName).store;
  await views.insertOne({ _id: 'A', state: { visits: 2 }, updatedAt: now, v2Revision: 1, v2WriteId: randomUUID() });
  const stale = await load(store, plan, ['A', 'B'], recording);
  await rival.delete('A');
  const { absentCandidateDocumentIds: _, ...create } = request(plan.projectionName, 'rival', 'A', 'B');
  assert.equal((await rival.commitProjectionSourceCommit({ ...create, joinMembershipFences: [],
    finalDocuments: [{ targetDocumentId: 'A', expectedRevision: null, finalDocument: { visits: 42 } }] })).status, 'committed');
  const rejected = await store.commitProjectionSourceCommit(seal(plan, stale, recording), stale);
  assert(rejected.status === 'rejected' && rejected.category === 'conflict' && rejected.retryable, JSON.stringify(rejected));
  assert.equal((await views.findOne({ _id: 'A' }))?.state.visits, 42);
  assert.equal(await options.joinMembershipCollection.countDocuments(), 0);
  assert.equal(await options.changeCollection.countDocuments(), 0);
}

async function checkViewSchemaAndWatch(db: Db, client: MongoClient) {
  const plan = request('schema', 'left', 'A', 'B');
  const { store, views } = fixture(db, client, plan.projectionName);
  await db.createCollection(views.collectionName, { validator: { $jsonSchema: {
    bsonType: 'object', required: ['_id', 'state', 'v2Revision'],
    properties: { state: { bsonType: 'object', required: ['visits'] }, v2Revision: { bsonType: 'int' } }
  } } });
  await views.createIndex({ 'state.visits': 1 }, { unique: true });
  const stream = views.watch([], { maxAwaitTimeMS: 200 });
  try {
    assert.equal(await stream.tryNext(), null, 'begin the raw view watch before any turns');
    const snapshot = await load(store, plan, ['A', 'B', 'C'], true);
    const guarded = seal({ ...plan, absentCandidateDocumentIds: ['B', 'C'] }, snapshot, true);
    assert.equal((await store.commitProjectionSourceCommit(guarded, snapshot)).status, 'committed');
    const event = await stream.tryNext();
    assert(event?.operationType === 'insert' && event.documentKey._id === 'A', JSON.stringify(event));
    assert.equal(await stream.tryNext(), null, 'no synthetic insert or delete reaches the raw view watch');
    assert.deepEqual(await views.distinct('_id'), ['A']);
    const duplicate = request('schema', 'right', 'D', 'E');
    const duplicateSnapshot = await load(store, duplicate, ['D', 'E'], true);
    const result = await store.commitProjectionSourceCommit(seal(duplicate, duplicateSnapshot, true), duplicateSnapshot);
    assert(result.status === 'rejected' && result.category === 'terminal' && !result.retryable, JSON.stringify(result));
  } finally {
    await stream.close();
  }
}

async function checkLegacyPresenceWriterPaths(db: Db, client: MongoClient) {
  const { store, options, views } = fixture(db, client, 'legacy_presence_writers');
  const rival = new MongoProjectionStore(options);
  const fenceCommands: CommandStartedEvent[] = [];
  const recordFence = (event: CommandStartedEvent) => {
    if (event.command.update === '_redemeine_join_document_fences') fenceCommands.push(event);
  };
  const checkpoint = { sequence: 0 };
  client.on('commandStarted', recordFence);
  try {
    await store.save('A', { visits: 1 }, checkpoint);
    // Even a cursor-only atomic batch upserts a row in the same physical view namespace.
    await rival.commitAtomic({ documents: [], links: [], cursorKey: 'cursor', cursor: checkpoint, dedupe: { upserts: [] } });
    const many = await store.commitAtomicMany({ mode: 'atomic-all', writes: [{
      routingKeySource: 'Order:one', documents: [{ mode: 'full', documentId: 'B', fullDocument: { visits: 2 }, checkpoint }],
      dedupe: { upserts: [] }
    }] });
    assert.equal(many.status, 'committed');
    await rival.delete('A');
    assert.equal(fenceCommands.length, 4);
    assert(fenceCommands.every(({ command }) => command.startTransaction === true && command.autocommit === false));
    assert.equal(new Set(fenceCommands.map(({ command }) => command.updates[0].q._id)).size, 1);
    assert.deepEqual((await views.distinct('_id')).sort(), ['B', 'cursor']);
  } finally {
    client.off('commandStarted', recordFence);
  }
}

async function checkSidecarReadiness(db: Db, client: MongoClient) {
  const { store, options, views } = fixture(db, client, 'sidecar_readiness');
  const sidecar = db.collection<{ _id: string; token: string }>('_redemeine_join_document_fences');
  const key = createHash('sha256').update(views.namespace).digest('hex');
  await db.admin().command({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: {
    failCommands: ['update'], errorCode: 13
  } });
  await assert.rejects(() => store.initializeProjectionSourceCommitStore(), /cannot write the dedicated joined document fence/);
  assert.equal(await options.dedupeCollection.countDocuments(), 0);
  assert.equal(await sidecar.findOne({ _id: key }), null);
  const fresh = new MongoProjectionStore(options);
  await fresh.initializeProjectionSourceCommitStore();
  assert.equal(await sidecar.findOne({ _id: key }), null, 'startup must not leave a fence rotation');
  await fresh.save('joined', { visits: 1 }, { sequence: 0 });
  const before = await sidecar.findOne({ _id: key });
  assert(before);
  await new MongoProjectionStore(options).initializeProjectionSourceCommitStore();
  assert.deepEqual(await sidecar.findOne({ _id: key }), before, 'restart must not rotate an existing fence');
}

async function checkJoinedEvidenceContract(db: Db, client: MongoClient, prepared: boolean) {
  const plan = request(`evidence_contract_${prepared}`, 'left', 'A', 'B');
  const { store, options, views } = fixture(db, client, plan.projectionName);
  const original = await load(store, plan, ['A', 'B'], true, prepared);
  const other = await load(store, plan, ['A', 'B'], true, prepared);
  assert.equal(original.joinedCommitEvidenceCapability, 'read-bound-original-v2');
  assert(original.joinedCommitReadId && other.joinedCommitReadId && original.joinedCommitReadId !== other.joinedCommitReadId);
  const witnessed = seal({ ...plan, mode: 'atomic-all-joined-witnessed', joinedCommitReadId: original.joinedCommitReadId }, original, true);
  const { joinedCommitEvidenceCapability: _, ...detached } = structuredClone(original);
  for (const evidence of [undefined, detached, other]) {
    const rejected = await store.commitProjectionSourceCommit(witnessed, evidence);
    assert(rejected.status === 'rejected' && rejected.category === 'terminal' && /original snapshot/.test(rejected.reason), JSON.stringify(rejected));
    assert.equal(await views.countDocuments(), 0);
    assert.equal(await options.joinMembershipCollection.countDocuments(), 0);
    assert.equal(await options.dedupeCollection.countDocuments(), 0);
    assert.equal(await options.changeCollection.countDocuments(), 0);
  }
  const accepted = await store.commitProjectionSourceCommit(witnessed, original);
  assert.equal(accepted.status, 'committed', JSON.stringify(accepted));
  assert.equal(await options.dedupeCollection.countDocuments(), 1);
}

function bindSaveTurn(plan: Request, snapshot: ProjectionSourceCommitSnapshot<State>): Request {
  const [target] = snapshot.targets;
  assert(target?.state && snapshot.joinedCommitReadId);
  return { ...plan, mode: 'atomic-all-joined-witnessed', joinedCommitReadId: snapshot.joinedCommitReadId,
    finalDocuments: [{ targetDocumentId: target.targetDocumentId, expectedRevision: target.revision,
      ...(target.legacyOriginal ? { legacyOriginal: target.legacyOriginal } : {}),
      finalDocument: { visits: target.state.visits + 1 } }] };
}

function assertUnversionedSave(row: ProjectionDocumentRecord<State> | null) {
  assert(row);
  for (const field of ['v2Revision', 'v2ObservedUpdatedAt', 'v2LegacyCheckpoint', 'v2LegacyCheckpointPresent']) {
    assert(!Object.hasOwn(row, field), `unversioned row must not have ${field}`);
  }
}

async function checkPostAdoptionGuard(ctx: ReturnType<typeof fixture<State>>, plan: Request) {
  const { options, store, views } = ctx;
  const updatedAt = '2026-12-03T00:00:00.000Z';
  const checkpoint = { sequence: 5 };
  await new MongoProjectionStore({ ...options, now: () => updatedAt }).save('A', { visits: 50 }, checkpoint);
  const saved = await views.findOne({ _id: 'A' });
  assert(saved);
  assert.equal(saved.v2Revision, 1, 'saving preserves the joined revision');
  assert.deepEqual([saved.v2ObservedUpdatedAt, saved.v2LegacyCheckpoint, saved.v2LegacyCheckpointPresent],
    [updatedAt, checkpoint, true]);
  const next = request(plan.projectionName, 'left', 'A', 'B');
  assert.deepEqual((await load(store, next, ['A'])).targets[0]?.state, { visits: 50 });
  // An unsupported writer leaves the adopted-row sentinel behind.
  await views.updateOne({ _id: 'A' }, { $set: { checkpoint: { sequence: 6 } } });
  await assert.rejects(() => load(store, next, ['A']), /Detected legacy writer after first touch: A/);
  await views.updateOne({ _id: 'A' }, { $set: { checkpoint, updatedAt: now } });
  await assert.rejects(() => load(store, next, ['A']), /Detected legacy writer after first touch: A/);
}

async function checkRefreshedSeedAdoption(db: Db, client: MongoClient) {
  const { absentCandidateDocumentIds: _, ...plan } = request('refreshed_seed', 'left', 'A', 'B');
  const ctx = fixture(db, client, plan.projectionName);
  const { store, options, views } = ctx;
  await store.save('A', { visits: 1 }, { sequence: 0 });
  const checkpoint = { sequence: 3 };
  const refreshed = await store.commitAtomicMany({ mode: 'atomic-all', writes: [{
    routingKeySource: 'Order:left', documents: [{ mode: 'full', documentId: 'A', fullDocument: { visits: 42 }, checkpoint }],
    dedupe: { upserts: [] }
  }] });
  assert.equal(refreshed.status, 'committed', JSON.stringify(refreshed));
  const snapshot = await load(store, plan, ['A']);
  assertUnversionedSave(await views.findOne({ _id: 'A' }));
  assert.deepEqual(snapshot.targets[0]?.legacyOriginal, { state: { visits: 42 }, checkpoint, updatedAt: now });
  assert.equal((await store.commitProjectionSourceCommit(bindSaveTurn(plan, snapshot), snapshot)).status, 'committed');
  const adopted = await views.findOne({ _id: 'A' });
  assert.deepEqual(adopted?.state, { visits: 43 });
  assert.equal(adopted?.v2Revision, 1);
  assert.equal((await options.dedupeCollection.findOne({ sourceId: plan.commit.streamId }))?.commitSequence, 4);
  await checkPostAdoptionGuard(ctx, plan);
}

async function checkLiteralJoinedSave(db: Db, client: MongoClient) {
  const { store, views } = fixture<unknown>(db, client, 'literal_save');
  const checkpoint = { sequence: 0, timestamp: '$$REMOVE' };
  const states = ['$$REMOVE', ['$state', { $add: [1, 2] }, null], { $add: [1, 2], 'dotted.key': '$state' }];
  for (const state of states) {
    await store.save('A', state, checkpoint);
    assert.deepEqual(await store.load('A'), state);
    assert.deepEqual((await views.findOne({ _id: 'A' }))?.checkpoint, checkpoint);
  }
}

async function checkSameCheckpointSave(db: Db, client: MongoClient, versioned: boolean) {
  const { absentCandidateDocumentIds: _, ...plan } = request(`same_save_${versioned}`, 'left', 'A', 'B');
  const { store, options, views } = fixture(db, client, plan.projectionName);
  const rival = new MongoProjectionStore(options);
  const checkpoint = { sequence: 0 };
  await store.save('A', { visits: 1 }, checkpoint);
  const inserted = await views.findOne({ _id: 'A' });
  assert.match(inserted?.v2WriteId ?? '', /^[0-9a-f-]{36}$/u, 'save upsert installs a token');
  assertUnversionedSave(inserted);
  if (versioned) await views.updateOne({ _id: 'A' }, { $set: { v2Revision: 7 } });
  const stale = await load(store, plan, ['A']);
  const staleTurn = bindSaveTurn(plan, stale);
  const commands: CommandStartedEvent[] = [];
  const monitor = (command: CommandStartedEvent) => commands.push(command);
  client.on('commandStarted', monitor);
  try {
    await rival.save('A', { visits: 42 }, checkpoint);
    assert.deepEqual(commands.map(({ commandName }) => commandName), ['update', 'update', 'commitTransaction']);
    const saved = await views.findOne({ _id: 'A' });
    assert(saved?.v2WriteId && saved.v2WriteId !== inserted?.v2WriteId);
    assert.deepEqual([saved.checkpoint, saved.updatedAt, saved.v2Revision], [checkpoint, now, versioned ? 7 : undefined]);
    if (!versioned) assertUnversionedSave(saved);
    const rejected = await store.commitProjectionSourceCommit(staleTurn, stale);
    assert(rejected.status === 'rejected' && rejected.category === 'conflict' && rejected.retryable, JSON.stringify(rejected));
    assert.equal(rejected.reason, 'projection source snapshot changed');
    assert.deepEqual(await views.findOne({ _id: 'A' }), saved);
    assert.equal(await options.joinMembershipCollection.countDocuments(), 0);
    assert.equal(await options.dedupeCollection.countDocuments(), 0);
    const fresh = await load(store, plan, ['A']);
    commands.length = 0;
    assert.equal((await store.commitProjectionSourceCommit(bindSaveTurn(plan, fresh), fresh)).status, 'committed');
    assert.equal(commands.find(({ command }) => command.update === views.collectionName)?.command.updates[0].q.v2WriteId, saved.v2WriteId);
    assert.equal((await views.findOne({ _id: 'A' }))?.state.visits, 43);
  } finally {
    client.off('commandStarted', monitor);
  }
}

export async function checkRealJoinedCandidateSnapshots(db: Db, client: MongoClient) {
  await checkRefreshedSeedAdoption(db, client);
  await checkLiteralJoinedSave(db, client);
  await checkSameCheckpointSave(db, client, false);
  await checkSameCheckpointSave(db, client, true);
  await checkJoinedEvidenceContract(db, client, true);
  await checkJoinedEvidenceContract(db, client, false);
  await checkSidecarReadiness(db, client);
  await checkDiscoveryRetry(db, client);
  await checkCoherentDiscovery(db, client);
  await checkCandidateAppears(db, client, false);
  await checkCandidateAppears(db, client, true);
  await checkCandidateReplaced(db, client, false);
  await checkCandidateReplaced(db, client, true);
  await checkViewSchemaAndWatch(db, client);
  await checkLegacyPresenceWriterPaths(db, client);
  return { refreshedSeedAdoptionAndPostAdoptionGuard: 'passed', literalJoinedSave: 'passed', sameCheckpointAndTimeSaveConflicts: 'passed', joinedEvidenceContract: 'passed', sidecarReadiness: 'passed', discoveryRetry: 'passed', coherentInterleavedDiscovery: 'passed', staleAbsence: 'passed', stalePresentAba: 'passed',
    viewSchemaUniqueAndRawWatch: 'passed', legacyPresenceWriterPaths: 'passed', preparedVsFallbackNegativeWriteSkew: [
    await checkWriteSkew(db, client, false), await checkWriteSkew(db, client, true)
  ] };
}
