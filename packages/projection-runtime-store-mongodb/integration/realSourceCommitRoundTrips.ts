import assert from 'node:assert/strict';
import { captureProjectionSourceEvent, replayProjectionChangeTransition, type ProjectionSourceCommit } from '@redemeine/projection-runtime-core';
import type { CommandStartedEvent, Db, MongoClient } from 'mongodb';
import {
  MongoProjectionStore,
  type MongoProjectionChangesRecord,
  type MongoSourceCommitPatchPlanEvent,
  type ProjectionDedupeRecord,
  type ProjectionDocumentRecord,
  type ProjectionLinkRecord
} from '../src';

import { source, sourceId, sourceKey, progressKey, quantityRequest, inlineRequest, inlineSnapshot, type State } from './sourceCommitRequests';

function roundtripStore(db: Db, mongoClient: MongoClient) {
  const collection = db.collection<ProjectionDocumentRecord<State>>('rt_docs');
  const changeCollection = db.collection<MongoProjectionChangesRecord>('rt_feed');
  const dedupeCollection = db.collection<ProjectionDedupeRecord>('rt_progress');
  const linkCollection = db.collection<ProjectionLinkRecord>('rt_links');
  let lastPlan: MongoSourceCommitPatchPlanEvent | undefined;
  return {
    collection,
    changeCollection,
    dedupeCollection,
    linkCollection,
    lastPlan: () => lastPlan,
    store: new MongoProjectionStore({
      collection,
      changeCollection,
      dedupeCollection,
      linkCollection,
      mongoClient,
      onSourceCommitPatchPlan(plan) {
        lastPlan = plan;
      }
    })
  };
}

function commandTrace(db: Db, mongoClient: MongoClient) {
  let rows: CommandStartedEvent[] | undefined;
  const listener = (event: CommandStartedEvent) => {
    if (event.databaseName === db.databaseName || event.commandName === 'commitTransaction' || event.commandName === 'abortTransaction') {
      rows?.push(event);
    }
  };
  mongoClient.on('commandStarted', listener);
  return {
    begin() {
      rows = [];
    },
    end() {
      const commands = rows ?? [];
      rows = undefined;
      return {
        order: commands.map(({ command, commandName }) => (typeof command[commandName] === 'string' ? `${commandName}:${command[commandName]}` : commandName)),
        transactions: commands.filter(({ command }) => command.startTransaction === true).length,
        writes: commands.reduce((sum, { command }) => sum + (Array.isArray(command.updates) ? command.updates.length : 0), 0),
        singleMajority: commands.some(
          ({ command, commandName }) => commandName === 'update' && command.autocommit !== false && command.writeConcern?.w === 'majority'
        )
      };
    },
    close() {
      mongoClient.off('commandStarted', listener);
    }
  };
}

async function seedRoundtrip(ctx: ReturnType<typeof roundtripStore>, strategy: 'own_record' | 'in_document', targets: string[], older: boolean) {
  const { collection, dedupeCollection } = ctx;
  const name = targets[0]!;
  await collection.insertMany(
    targets.map((_id) => ({
      _id,
      state: { quantity: 0 },
      v2Revision: 1,
      updatedAt: 'seed',
      ...(!older ? { v2WriteId: source(0).commitId } : {}),
      ...(strategy === 'in_document' ? { sourceProgress: { [sourceKey]: 0 } } : {})
    }))
  );
  if (strategy === 'own_record')
    await dedupeCollection.insertOne({
      _id: progressKey(name),
      checkpoint: { sequence: 0 },
      projectionName: name,
      projectionGeneration: 'g1',
      sourceId,
      commitSequence: 0,
      updatedAt: 'seed'
    });
}

async function checkRoundtrip(
  ctx: ReturnType<typeof roundtripStore>,
  trace: ReturnType<typeof commandTrace>,
  strategy: 'own_record' | 'in_document',
  recording: boolean,
  targets: string[],
  cold = false,
  older = false
) {
  const { store } = ctx;
  const name = targets[0]!;
  await seedRoundtrip(ctx, strategy, targets, older);
  const commit = source(1);
  trace.begin();
  const snapshot = await store.loadProjectionSourceCommitSnapshot({
    projectionName: name,
    projectionGeneration: 'g1',
    prepareSourceCommit: true,
    progressStrategy: strategy,
    targetDocumentIds: targets,
    links: [],
    ...(strategy === 'own_record' ? { sourceId } : {}),
    ...(recording ? { changeIdentity: { sourceId, commitId: commit.commitId, commitSequence: 1, collection: 'views' } } : {})
  });
  const request = quantityRequest(name, snapshot, commit, strategy, { quantity: 1, lastUpdated: commit.events[0].timestamp }, recording);
  assert.equal((await store.commitProjectionSourceCommit(request, snapshot)).status, 'committed');
  const observed = trace.end();
  const single = strategy === 'in_document' && targets.length === 1 && !recording && !older;
  const expected = [
    ...(cold ? ['createIndexes:rt_progress', 'listIndexes:rt_progress', 'find:rt_progress', 'commitTransaction'] : []),
    ...targets.map(() => 'find:rt_docs'),
    ...(strategy === 'own_record' ? ['find:rt_progress'] : []),
    ...(older ? ['find:rt_docs'] : []),
    ...targets.map(() => 'update:rt_docs'),
    ...(strategy === 'own_record' ? ['update:rt_progress'] : []),
    ...(recording ? ['update:rt_feed'] : []),
    ...(!single ? ['commitTransaction'] : [])
  ];
  assert.deepEqual(observed, {
    order: expected,
    transactions: Number(cold) + Number(!single),
    writes: targets.length + Number(strategy === 'own_record') + Number(recording),
    singleMajority: single
  });
  for (const id of targets) assert.deepEqual(await store.load(id), { quantity: 1, lastUpdated: source(1).events[0].timestamp });
  if (recording) {
    const receipt = await ctx.changeCollection.findOne({ projectionName: name, commitSequence: 1 });
    assert.equal(receipt?.kind, 'projection_changes');
    assert.deepEqual(
      receipt.targets.map(({ targetDocumentId }) => targetDocumentId),
      targets
    );
  }
  return { strategy, recording, fanout: targets.length, cold, older, ...observed };
}

async function checkPreparedRace(ctx: ReturnType<typeof roundtripStore>, trace: ReturnType<typeof commandTrace>) {
  const { store, collection } = ctx;
  const id = 'race';
  const get = () => inlineSnapshot(store, id, false);
  const marker = '00000000-0000-4000-8000-000000000005';
  await collection.insertOne({ _id: id, state: { quantity: 0 }, updatedAt: 'constant', v2Revision: 1, v2WriteId: marker, sourceProgress: { [sourceKey]: 0 } });
  const snapshot = await get();
  const request = quantityRequest(id, snapshot, source(1), 'in_document', { quantity: 4 });
  const fresh = await get();
  trace.begin();
  assert.equal((await store.commitProjectionSourceCommit(quantityRequest(id, fresh, source(1), 'in_document', { quantity: 4 }), fresh)).status, 'committed');
  const commitOnly = trace.end();
  assert.deepEqual(commitOnly.order, ['update:rt_docs']);
  assert.equal(commitOnly.transactions, 0);
  assert.equal((await store.commitProjectionSourceCommit(request, snapshot)).status, 'rejected');
  await collection.replaceOne(
    { _id: id },
    { state: { quantity: 7 }, updatedAt: 'constant', v2Revision: 1, v2WriteId: '00000000-0000-4000-8000-000000000006', sourceProgress: { [sourceKey]: 0 } }
  );
  assert.equal((await store.commitProjectionSourceCommit(request, snapshot)).status, 'rejected');
  assert.deepEqual(await store.load(id), { quantity: 7 });

  const beforeLegacyWrite = await get();
  const prepared = quantityRequest(id, beforeLegacyWrite, source(1), 'in_document', { quantity: 9 });
  await store.save(id, { quantity: 8 }, { sequence: 99 });
  const afterLegacyWrite = await store.commitProjectionSourceCommit(prepared, beforeLegacyWrite);
  assert.equal(afterLegacyWrite.status, 'rejected');
  assert.equal(afterLegacyWrite.category, 'conflict');
  assert.deepEqual(await store.load(id), { quantity: 8 });
  assert.deepEqual(await store.getCheckpoint(id), { sequence: 99 });
  return commitOnly;
}

async function checkEmptyReceipt(ctx: ReturnType<typeof roundtripStore>, trace: ReturnType<typeof commandTrace>) {
  const { store } = ctx;
  const scope = { projectionName: 'empty', projectionGeneration: 'g1' };
  const emptyTurn = (commit: ProjectionSourceCommit) => ({
    ...scope,
    version: 1 as const,
    mode: 'atomic-all' as const,
    commit,
    stagedLinks: [],
    finalDocuments: [],
    progress: { strategy: 'in_document' as const, targets: [] },
    additionalWrites: [{ kind: 'projection_changes' as const, collection: 'views', targets: [] }] as const
  });
  const get = (commit: ProjectionSourceCommit) =>
    store.loadProjectionSourceCommitSnapshot({
      ...scope,
      prepareSourceCommit: true,
      progressStrategy: 'in_document',
      targetDocumentIds: [],
      links: [],
      changeIdentity: { sourceId, commitId: commit.commitId, commitSequence: commit.commitSequence, collection: 'views' }
    });
  const commit = source(1);
  const snapshot = await get(commit);
  const request = emptyTurn(commit);
  assert.equal((await store.commitProjectionSourceCommit(request, snapshot)).status, 'committed');
  trace.begin();
  const replay = await store.commitProjectionSourceCommit(request, snapshot);
  assert.equal(replay.status, 'committed');
  assert.equal(replay.replayed, true);
  const duplicate = trace.end();
  assert.deepEqual(duplicate.order, ['update:rt_feed', 'abortTransaction', 'find:rt_feed']);
  const mismatch = { ...commit, commitId: source(2).commitId };
  assert.deepEqual(await store.commitProjectionSourceCommit(emptyTurn(mismatch), await get(mismatch)), {
    version: 1,
    status: 'rejected',
    category: 'terminal',
    retryable: false,
    reason: 'projection change source commit or collection identity mismatch'
  });
  return duplicate;
}

async function checkOwnProgressRace(ctx: ReturnType<typeof roundtripStore>, trace: ReturnType<typeof commandTrace>) {
  const { store, dedupeCollection } = ctx;
  const id = 'own-off';
  const scope = { projectionName: id, projectionGeneration: 'g1' };
  const snapshot = await store.loadProjectionSourceCommitSnapshot({
    ...scope,
    prepareSourceCommit: true,
    targetDocumentIds: [id],
    links: [],
    progressStrategy: 'own_record',
    sourceId
  });
  const request = quantityRequest(id, snapshot, source(2), 'own_record', { quantity: 99 });
  await dedupeCollection.updateOne({ _id: progressKey(id) }, { $set: { commitSequence: 2 } });
  trace.begin();
  const raced = await store.commitProjectionSourceCommit(request, snapshot);
  const race = trace.end();
  assert.deepEqual(race.order, ['update:rt_docs', 'update:rt_progress', 'abortTransaction']);
  assert.equal(raced.status, 'rejected');
  assert.equal(raced.category, 'conflict');
  assert.deepEqual(await store.load(id), { quantity: 1, lastUpdated: source(1).events[0].timestamp });
  return race;
}

async function checkSignedZero(ctx: ReturnType<typeof roundtripStore>, trace: ReturnType<typeof commandTrace>, recording: boolean, intermediate = false) {
  const { store, collection, changeCollection } = ctx;
  const id = intermediate ? 'signed-zero-final-negative' : recording ? 'signed-zero-on' : 'signed-zero-off';
  const initial = { quantity: +0 };
  await collection.insertOne({ _id: id, state: initial, updatedAt: 'seed', v2Revision: 1, v2WriteId: source(0).commitId, sourceProgress: { [sourceKey]: 0 } });
  trace.begin();
  const snapshot = await inlineSnapshot(store, id, recording);
  const captured = captureProjectionSourceEvent(
    snapshot.targets[0]!.state!,
    source(1).events[0],
    (draft) => {
      if (intermediate) draft.quantity = 1;
      draft.quantity = -0;
    },
    false,
    { snapshot, targetId: id }
  );
  const result = await store.commitProjectionSourceCommit(inlineRequest(id, captured, recording), snapshot);
  assert.equal(result.status, 'committed');
  assert.deepEqual(trace.end().order, ['find:rt_docs', 'update:rt_docs', ...(recording ? ['update:rt_feed', 'commitTransaction'] : [])]);
  const row = await collection.findOne({ _id: id });
  assert.ok(row);
  assert.deepEqual(row.state, { quantity: intermediate ? -0 : +0 }); // Strict equality distinguishes the zero signs.
  assert.equal(row.v2Revision, 2);
  assert.equal(row.sourceProgress?.[sourceKey], 1);
  const receipt = await changeCollection.findOne({ projectionName: id });
  if (recording) {
    assert.equal(receipt?.kind, 'projection_changes');
    const [transition] = receipt.targets[0]!.transitions;
    assert.equal(transition?.changeType, 'noop');
    assert.deepEqual(transition.patch, []);
    assert.deepEqual(replayProjectionChangeTransition(initial, transition), row.state);
  } else assert.equal(receipt, null);
  return 'passed';
}

async function checkRecordedStateBoundary(ctx: ReturnType<typeof roundtripStore>, trace: ReturnType<typeof commandTrace>) {
  const { store, collection, changeCollection } = ctx;
  for (const kind of ['scalar-zero', 'replacement-zero', 'Map', 'Set', 'strict-opt-out']) {
    const id = `recorded-boundary-${kind}`;
    const initial = { quantity: 0, nested: { quantity: 0 }, items: null };
    const seed = { _id: id, state: initial, updatedAt: 'seed', v2Revision: 1, v2WriteId: source(0).commitId, sourceProgress: { [sourceKey]: 0 } };
    await collection.insertOne(seed);
    trace.begin();
    const recording = kind !== 'strict-opt-out';
    const snapshot = await inlineSnapshot(store, id, recording);
    const captured = captureProjectionSourceEvent(
      snapshot.targets[0]!.state!,
      source(1).events[0],
      (draft) => {
        if (kind === 'Map') draft.items = new Map([['orders', 4]]);
        else if (kind === 'Set') draft.items = new Set(['orders']);
        else if (kind === 'replacement-zero') draft.nested = { quantity: -0 };
        else {
          draft.quantity = 1;
          draft.quantity = -0;
        }
      },
      false,
      { snapshot, targetId: id }
    );
    const request = { ...inlineRequest(id, captured, recording), validateStateChanges: true as const };
    const result = await store.commitProjectionSourceCommit(request, snapshot);
    assert.equal(result.status, 'rejected', kind);
    assert.equal(result.category, 'terminal', kind);
    assert.match(result.reason, /portable JSON|Invalid projection state change hint|projection change patch/, kind);
    assert.equal(trace.end().writes, 0, kind);
    assert.deepEqual(await collection.findOne({ _id: id }), seed, kind);
    assert.equal(await changeCollection.findOne({ projectionName: id }), null, kind);
  }
  return 'passed';
}

async function checkDateReplacement(ctx: ReturnType<typeof roundtripStore>, trace: ReturnType<typeof commandTrace>, nested: boolean) {
  const { store, collection, changeCollection } = ctx;
  const id = nested ? 'date-replacement-nested-with-scalar' : 'date-replacement';
  const when = new Date('2020-01-02T12:34:56.000Z');
  const initial: State = { quantity: 0, ...(nested ? { lines: [{ when }] } : { when }) };
  await collection.insertOne({ _id: id, state: initial, updatedAt: 'seed', v2Revision: 1, v2WriteId: source(0).commitId, sourceProgress: { [sourceKey]: 0 } });
  trace.begin();
  const snapshot = await inlineSnapshot(store, id, false);
  const captured = captureProjectionSourceEvent(
    snapshot.targets[0]!.state!,
    source(1).events[0],
    (draft) => {
      const target = nested ? draft.lines![0]! : draft;
      const next = new Date(target.when!.getTime());
      next.setUTCFullYear(2027);
      target.when = next;
      if (nested) draft.quantity++;
    },
    false,
    { snapshot, targetId: id }
  );
  const result = await store.commitProjectionSourceCommit(inlineRequest(id, captured, false), snapshot);
  const observed = trace.end();
  assert.equal(result.status, 'committed');
  assert.deepEqual(observed.order, ['find:rt_docs', 'update:rt_docs']);
  assert.equal(observed.singleMajority, true);
  assert.deepEqual(ctx.lastPlan(), { mode: 'delta', historyRecording: 'disabled' });
  const row = await collection.findOne({ _id: id });
  assert.ok(row);
  const persistedDate = nested ? row.state.lines?.[0]?.when : row.state.when;
  assert.equal(persistedDate?.toISOString(), '2027-01-02T12:34:56.000Z');
  assert.equal(row.state.quantity, nested ? 1 : 0);
  assert.equal(row.v2Revision, 2);
  assert.equal(row.sourceProgress?.[sourceKey], 1);
  assert.equal(await changeCollection.countDocuments({ projectionName: id }), 0);
  return 'passed';
}

export async function checkRealSourceCommitRoundTrips(db: Db, mongoClient: MongoClient) {
  const ctx = roundtripStore(db, mongoClient);
  await db.createCollection(ctx.changeCollection.collectionName);
  const trace = commandTrace(db, mongoClient);
  try {
    const inline = await checkRoundtrip(ctx, trace, 'in_document', false, ['inline'], true);
    const warmInline = await checkRoundtrip(ctx, trace, 'in_document', false, ['warm-inline']);
    const olderInline = await checkRoundtrip(ctx, trace, 'in_document', false, ['older-inline'], false, true);
    const ownOff = await checkRoundtrip(ctx, trace, 'own_record', false, ['own-off']);
    const ownOn = await checkRoundtrip(ctx, trace, 'own_record', true, ['own-on']);
    const fanout = await checkRoundtrip(ctx, trace, 'own_record', true, ['fanout-a', 'fanout-b']);
    const storeOnly = await checkPreparedRace(ctx, trace);
    const duplicateEmpty = await checkEmptyReceipt(ctx, trace);
    const ownProgressRace = await checkOwnProgressRace(ctx, trace);
    const signedZero = {
      on: await checkSignedZero(ctx, trace, true),
      off: await checkSignedZero(ctx, trace, false),
      finalizedNegativeOff: await checkSignedZero(ctx, trace, false, true)
    };
    const recordedStateBoundary = await checkRecordedStateBoundary(ctx, trace);
    const dateReplacement = { topLevel: await checkDateReplacement(ctx, trace, false), nestedWithScalar: await checkDateReplacement(ctx, trace, true) };
    return {
      inline,
      warmInline,
      olderInline,
      ownOff,
      ownOn,
      fanout,
      storeOnly,
      duplicateEmpty,
      ownProgressRace,
      signedZero,
      recordedStateBoundary,
      dateReplacement
    };
  } finally {
    trace.close();
  }
}
