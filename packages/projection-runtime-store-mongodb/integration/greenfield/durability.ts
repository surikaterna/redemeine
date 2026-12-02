import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type ProjectionGreenfieldCommitStore, projectionGreenfieldCursorKey, projectionUuidToBase64Url22 } from '@redemeine/projection-runtime-core';
import type { CommandStartedEvent, Db, MongoClient } from 'mongodb';
import { definition, fixture, majorityCommit, order, orderSource, type Placement, requireTrace, sameOperation, scope, turn } from './fixture';
import { eventually, pauseReplication } from './topology';

const target = 'Order42';
const input = turn(0, order, orderSource, ['bump']);

function setup(client: MongoClient, db: Db, placement: Placement, history: boolean, timeoutMS: number, beforeWrite?: () => Promise<void>) {
  const direct = placement === 'in_document' && !history;
  const f = fixture(client, db, placement, history, direct, timeoutMS);
  const config = definition(placement, direct);
  const { process } = f.dispatch(direct ? config : {
    ...config, joinStreams: [{ aggregate: order, handlers: {
      bump(draft, _event, context) {
        if (draft) draft.count++;
        context.unsubscribeFrom(order, order.aggregateId);
      }
    } }]
  }, beforeWrite ? {
    loadProjectionSourceCommitSnapshot: f.store.loadProjectionSourceCommitSnapshot.bind(f.store),
    async commitProjectionSourceCommit(plan) {
      await beforeWrite();
      return f.store.commitProjectionSourceCommit(plan);
    }
  } : f.store);
  return { ...f, direct, process, async seedAll() {
    await f.seed(target);
    if (!direct) await f.seedMembers([target]);
    // Guarantees that the followers both have the baseline before the gate stops replication.
    await f.views.insertOne(
      { _id: 'barrier', state: null, revision: 1, incarnation: randomUUID() }, { writeConcern: { w: 3, journal: true } }
    );
  } };
}

function mutationCommands(commands: readonly CommandStartedEvent[], direct: boolean) {
  const started = commands.findIndex((e) => e.commandName === 'update' && e.command.update === 'views');
  assert(started >= 1);
  const mutations = commands.slice(started);
  assert(!mutations.some(({ commandName }) => commandName === 'find'));
  if (direct) return mutations;
  return mutations.filter(({ commandName }) => commandName === 'commitTransaction');
}

function noHistoryReads(commands: readonly CommandStartedEvent[]) {
  assert(!commands.some(({ commandName, command }) => commandName === 'find' && command.find === 'changes'));
}

export async function retryOriginalUpdate(client: MongoClient, db: Db) {
  const f = setup(client, db, 'in_document', false, 5000);
  await f.seedAll();
  const admin = db.admin();
  await admin.command({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: {
    appName: 'redemeine-greenfield-owner', failCommands: ['update'],
    closeConnection: true
  } });
  try {
    f.commands.length = 0;
    const result = await f.process(input);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    const mutation = mutationCommands(f.commands, true);
    requireTrace(f.commands, ['find:views', 'update:views', 'update:views']);
    sameOperation(mutation[0]!, mutation[1]!);
    noHistoryReads(f.commands);
    await assertApplied(f, false);
    await f.close();
  } finally {
    await admin.command({ configureFailPoint: 'failCommand', mode: 'off' });
    f.stopTracing();
  }
}

export async function readProofFailure(client: MongoClient, db: Db) {
  const f = setup(client, db, 'own_record', true, 5000);
  const admin = db.admin();
  try {
    // Both the empty and actionable routing result must wait for the read snapshot proof.
    for (const empty of [true, false]) {
      if (!empty) await f.seedAll();
      await admin.command({ configureFailPoint: 'failCommand', mode: { times: 2 }, data: {
        appName: 'redemeine-greenfield-owner', failCommands: ['commitTransaction'], errorCode: 50
      } });
      f.commands.length = 0;
      assert.equal((await f.process(input)).status, 'retryable');
      requireTrace(f.commands, ['find:engine', ...(empty ? [] : ['find:views', 'find:engine']),
        'commitTransaction:admin', 'commitTransaction:admin']);
      assert.equal(await f.marker(target), undefined);
      assert.equal(await f.changes.countDocuments(), 0);
    }
    assert.equal((await f.process(input)).status, 'completed');
    await assertApplied(f, true);
  } finally {
    await admin.command({ configureFailPoint: 'failCommand', mode: 'off' });
    await f.close();
  }
}

async function assertApplied(f: ReturnType<typeof setup>, history: boolean) {
  const view = await f.state(target);
  assert.equal(view?.state.count, 1);
  assert.equal(view?.revision, 2);
  assert.equal(await f.marker(target), 0);
  assert.deepEqual(await f.members(), []);
  assert.equal(await f.changes.countDocuments(), Number(history));
}

async function proveBlocked(store: ProjectionGreenfieldCommitStore, placement: Placement) {
  await assert.rejects(store.loadProjectionSourceCommitSnapshot({
    ...scope, sourceId: orderSource, progressPlacement: placement, targetDocumentIds: [target], routedMemberships: []
  }, async () => assert.fail('unresolved store entered a reducer')));
}

export async function replicationFault(
  client: MongoClient, control: MongoClient, db: Db, placement: Placement, history: boolean, rollback: boolean
) {
  let fault: Awaited<ReturnType<typeof pauseReplication>> | undefined;
  const f = setup(client, db, placement, history, 1200, async () => { fault = await pauseReplication(control); });
  await f.seedAll();
  try {
    f.commands.length = 0;
    const result = await f.process(input);
    assert.equal(result.status, 'unresolved', JSON.stringify({ result, commands: f.commands.map(({ commandName }) => commandName) }));
    const topology = fault;
    assert(topology, `replication pause failed before the original write: ${JSON.stringify(result)}`);
    const mutation = mutationCommands(f.commands, f.direct);
    assert(mutation.length >= (f.direct ? 1 : 2));
    for (const command of mutation.slice(1)) sameOperation(mutation[0]!, command);
    noHistoryReads(f.commands);
    await assertLocalOnly(topology.primary.db(db.databaseName), f.direct, placement);
    f.commands.length = 0;
    await proveBlocked(f.store, placement);
    await assert.rejects(f.store.close());
    requireTrace(f.commands, []);
    if (rollback) await forceRollback(f, topology, client, db, placement, history);
    else await latePublication(f, topology, mutation[0]!, history);
  } finally {
    await fault?.resume().catch(() => undefined);
    await fault?.close();
    f.stopTracing();
  }
}

async function assertLocalOnly(db: Db, direct: boolean, placement: Placement) {
  const views = db.collection<{ _id: string; state: { count: number }; sourceProgress?: Record<string, number> }>('views');
  const local = { readConcern: { level: 'local' } } as const;
  const majority = { readConcern: { level: 'majority' } } as const;
  const localView = await views.findOne({ _id: target }, local);
  const durableView = await views.findOne({ _id: target }, majority);
  assert.equal(localView?.state.count, 1);
  assert.equal(durableView?.state.count, 0);
  const engine = db.collection<{ _id: string; kind: string; sequence?: number }>('engine');
  if (placement === 'in_document') {
    const key = projectionUuidToBase64Url22(orderSource);
    assert.equal(localView?.sourceProgress?.[key], 0);
    assert.equal(durableView?.sourceProgress?.[key], undefined);
  } else {
    const _id = projectionGreenfieldCursorKey(scope, target, orderSource);
    assert.equal((await engine.findOne({ _id }, local))?.sequence, 0);
    assert.equal(await engine.findOne({ _id }, majority), null);
  }
  if (!direct) {
    assert.equal(await engine.countDocuments({ kind: 'members' }, local), 0);
    assert.equal(await engine.countDocuments({ kind: 'members' }, majority), 1);
  }
}

async function forceRollback(
  f: ReturnType<typeof setup>, topology: Awaited<ReturnType<typeof pauseReplication>>, client: MongoClient,
  db: Db, placement: Placement, history: boolean
) {
  await topology.rollBack();
  assert.equal((await f.state(target))?.state.count, 0);
  assert.deepEqual(await f.members(), f.direct ? [] : [target]);
  assert.equal(await f.marker(target), undefined);
  assert.equal(await f.changes.countDocuments(), 0);
  await proveBlocked(f.store, placement);
  // This isolated test harness controls elections and verified rollback on the old primary.
  // The host must not replace an unresolved owner merely on EOF/absence, as above.
  f.stopTracing();
  const replacement = setup(client, db, placement, history, 5000);
  try {
    assert.equal((await replacement.process(input)).status, 'completed');
    await assertApplied(replacement, history);
  } finally {
    await replacement.close();
  }
}

async function latePublication(
  f: ReturnType<typeof setup>, topology: Awaited<ReturnType<typeof pauseReplication>>, original: CommandStartedEvent, history: boolean
) {
  await topology.resume();
  await eventually(async () => (await f.marker(target)) === 0 || undefined, 'the original application became majority-visible');
  const result = await f.store.resolvePendingCommit();
  if (f.direct) {
    assert.equal(result.status, 'unresolved'); // updateOne identity is no longer available to the public driver API.
    requireTrace(f.commands, []);
  } else {
    assert.equal(result.status, 'committed', JSON.stringify(result));
    assert(f.commands.length > 0);
    for (const command of f.commands) {
      majorityCommit(command);
      sameOperation(command, original);
    }
    f.commands.length = 0;
    assert.equal((await f.process(input)).status, 'completed');
    requireTrace(f.commands, ['find:engine', 'commitTransaction:admin']);
    await f.close();
  }
  await assertApplied(f, history);
}
