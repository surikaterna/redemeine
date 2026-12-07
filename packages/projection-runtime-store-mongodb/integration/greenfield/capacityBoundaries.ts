import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type ProjectionGreenfieldCommitStore, projectionUuidToBase64Url22 } from '@redemeine/projection-runtime-core';
import { BSON, type Db, Double, Long, type MongoClient } from 'mongodb';
import { definition, durable, fixture, order, orderSource, type Placement, requireTrace, turn } from './fixture';

const limit = 16 * 1024 * 1024;
const _id = order.aggregateId;
const incarnation = randomUUID();
const retainedSource = randomUUID();
const retainedKey = projectionUuidToBase64Url22(retainedSource);
const currentKey = projectionUuidToBase64Url22(orderSource);

function pad(size: number, budget: number): string {
  return 'x'.repeat(budget - size);
}

function dispatcher(f: ReturnType<typeof fixture>, placement: Placement, value: string, forceFull = false) {
  const store: ProjectionGreenfieldCommitStore = forceFull ? {
    loadProjectionSourceCommitSnapshot: f.store.loadProjectionSourceCommitSnapshot.bind(f.store),
    commitProjectionSourceCommit: (plan) => f.store.commitProjectionSourceCommit({ ...plan, views: plan.views.map((view) => ({ ...view })) })
  } : f.store;
  return f.dispatch({ ...definition(placement, true), fromStream: { aggregate: order, handlers: {
    fill(draft) { if (draft) draft.values = value; }
  } } }, store);
}

async function assertHealthy(f: ReturnType<typeof fixture>) {
  assert.deepEqual(await f.store.resolvePendingCommit(), { status: 'idle' });
  assert.equal(await f.changes.countDocuments(), 0);
  await f.close();
}

export async function retainedFieldsBoundary(client: MongoClient, db: Db, delta: number) {
  const f = fixture(client, db, 'in_document', false, true);
  const sourceProgress = { [retainedKey]: Long.fromNumber(4), [currentKey]: Long.ZERO };
  // Double(1) and Long(4) would shrink if calculated from promoted JS numbers on read.
  const retainedField = { units: new Double(1), flag: 'retained' };
  const seed = { _id, state: { count: 0 }, revision: Long.ONE, incarnation, sourceProgress, retainedField };
  const next = { ...seed, state: { count: 0, values: '' }, revision: 2, sourceProgress: { ...sourceProgress, [currentKey]: 1 } };
  const { process } = dispatcher(f, 'in_document', pad(BSON.calculateObjectSize(next), limit + delta));
  await f.views.insertOne(seed);
  f.commands.length = 0;
  const result = await process(turn(1, order, orderSource, ['fill']));
  assert.equal(result.status, delta < 0 ? 'completed' : 'terminal', JSON.stringify(result));
  if ('reason' in result) assert.match(result.reason, /document exceeds 16 MiB/);
  requireTrace(f.commands, delta < 0 ? ['find:views', 'update:views'] : ['find:views']);
  const stored = await f.views.findOne({ _id }, { ...durable, promoteValues: false });
  assert(stored);
  assert.equal(stored.revision.valueOf().toString(), delta < 0 ? '2' : '1');
  assert.deepEqual(stored.retainedField, retainedField);
  assert.deepEqual(stored.sourceProgress[retainedKey], sourceProgress[retainedKey]);
  assert.equal(stored.sourceProgress[currentKey].valueOf().toString(), delta < 0 ? '1' : '0');
  if (delta < 0) {
    const raw = await f.views.findOne<Buffer>({ _id }, { ...durable, raw: true });
    assert.equal(raw?.byteLength, limit + delta, JSON.stringify({
      fields: Object.keys(stored), markerKeys: Object.keys(stored.sourceProgress),
      stateKeys: Object.keys(stored.state), valueLength: stored.state.values.length
    }));
  }
  else assert.equal(stored.state.values, undefined);
  assert.equal(await f.engine.countDocuments(), 0);
  await assertHealthy(f);
}

export async function bulkStatementBoundary(client: MongoClient, db: Db, delta: number) {
  const f = fixture(client, db, 'own_record', false, true);
  const seed = { _id, state: { count: 0 }, revision: 1, incarnation };
  const statement = {
    q: { _id, revision: 1, incarnation }, u: { $set: { state: { count: 0, values: '' }, revision: 2 } },
    collation: { locale: 'simple' }, upsert: false
  };
  const { process } = dispatcher(f, 'own_record', pad(BSON.calculateObjectSize(statement), limit + delta), true);
  await f.views.insertOne(seed);
  f.commands.length = 0;
  const result = await process(turn(0, order, orderSource, ['fill']));
  assert.equal(result.status, delta < 0 ? 'completed' : 'terminal', JSON.stringify(result));
  if ('reason' in result) assert.match(result.reason, /bulk item must be smaller than 16 MiB/);
  const readTrace = ['find:views', 'find:engine', 'commitTransaction:admin'];
  requireTrace(f.commands, delta < 0 ? [...readTrace, 'update:views', 'update:engine', 'commitTransaction:admin'] : readTrace);
  if (delta < 0) {
    assert.equal(BSON.calculateObjectSize(f.commands[3]!.command.updates[0]), limit + delta);
    assert.equal(await f.marker(_id), 0);
    assert.equal((await f.state(_id))?.revision, 2);
  } else {
    assert.deepEqual(await f.state(_id), seed);
    assert.equal(await f.engine.countDocuments(), 0);
  }
  await assertHealthy(f);
}
