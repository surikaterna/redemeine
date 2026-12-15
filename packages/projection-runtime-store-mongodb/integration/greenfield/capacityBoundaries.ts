import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type ProjectionGreenfieldCommitStore, projectionUuidToBase64Url22 } from '@redemeine/projection-runtime-core';
import { BSON, BSONRegExp, type CommandSucceededEvent, type Db, type Document, Double, Long, MongoClient } from 'mongodb';
import { definition, durable, fixture, order, orderSource, type Placement, requireTrace, sameOperation, scope, turn } from './fixture';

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
  const store: ProjectionGreenfieldCommitStore = forceFull
    ? {
        loadProjectionSourceCommitSnapshot: f.store.loadProjectionSourceCommitSnapshot.bind(f.store),
        commitProjectionSourceCommit: (plan) => f.store.commitProjectionSourceCommit({ ...plan, views: plan.views.map((view) => ({ ...view })) })
      }
    : f.store;
  return f.dispatch(
    {
      ...definition(placement, true),
      fromStream: {
        aggregate: order,
        handlers: {
          fill(draft) {
            if (draft) draft.values = value;
          }
        }
      }
    },
    store
  );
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
  const value = pad(BSON.serialize(next).length, limit + delta);
  assert.equal(BSON.serialize({ ...next, state: { count: 0, values: value } }).length, limit + delta);
  const { process } = dispatcher(f, 'in_document', value);
  await f.views.insertOne(seed);
  f.commands.length = 0;
  const result = await process(turn(1, order, orderSource, ['fill']));
  assert.equal(result.status, delta <= 0 ? 'completed' : 'unresolved', JSON.stringify(result));
  requireTrace(f.commands, ['find:views', 'update:views']);
  const stored = await f.views.findOne({ _id }, { ...durable, promoteValues: false });
  assert(stored);
  assert.equal(stored.revision.valueOf().toString(), delta <= 0 ? '2' : '1');
  assert.deepEqual(stored.retainedField, retainedField);
  assert.deepEqual(stored.sourceProgress[retainedKey], sourceProgress[retainedKey]);
  assert.equal(stored.sourceProgress[currentKey].valueOf().toString(), delta <= 0 ? '1' : '0');
  if (delta <= 0) {
    const raw = await f.views.findOne<Buffer>({ _id }, { ...durable, raw: true });
    assert.equal(
      raw?.byteLength,
      limit + delta,
      JSON.stringify({
        fields: Object.keys(stored),
        markerKeys: Object.keys(stored.sourceProgress),
        stateKeys: Object.keys(stored.state),
        valueLength: stored.state.values.length
      })
    );
  } else assert.equal(stored.state.values, undefined);
  assert.equal(await f.engine.countDocuments(), 0);
  if (delta <= 0) return assertHealthy(f);
  f.commands.length = 0;
  assert.equal((await f.store.resolvePendingCommit()).status, 'unresolved');
  await assert.rejects(f.store.close(), /unresolved/);
  requireTrace(f.commands, []);
  f.stopTracing();
}

async function updateReply<T>(client: MongoClient, run: () => Promise<T>) {
  const replies: Document[] = [];
  const capture = (event: CommandSucceededEvent) => {
    if (event.commandName === 'update') replies.push(event.reply as Document);
  };
  client.on('commandSucceeded', capture);
  try {
    const outcome = await run();
    assert.equal(replies.length, 1);
    return { outcome, reply: replies[0]! };
  } finally {
    client.off('commandSucceeded', capture);
  }
}

async function withConcern<T>(db: Db, run: () => Promise<T>) {
  await db.admin().command({
    configureFailPoint: 'failCommand',
    mode: { times: 1 },
    data: { appName: 'redemeine-greenfield-owner', failCommands: ['update'], writeConcernError: { code: 64, errmsg: 'test concern' } }
  });
  try {
    return await run();
  } finally {
    await db.admin().command({ configureFailPoint: 'failCommand', mode: 'off' });
  }
}

export async function concernOnlyRollback(client: MongoClient, db: Db) {
  const f = fixture(client, db, 'in_document', true, true);
  await f.seed(_id);
  const before = await f.state(_id);
  const { process } = f.dispatch(definition('in_document', true));
  f.commands.length = 0;
  const { outcome, reply } = await withConcern(db, () => updateReply(client, () => process(turn(0, order, orderSource, ['bump']))));
  assert.equal(reply.nModified, 1);
  assert.equal(reply.writeErrors, undefined);
  assert.equal(reply.writeConcernError.code, 64);
  assert.equal(outcome.status, 'retryable', JSON.stringify(outcome));
  requireTrace(f.commands, ['find:views', 'update:views', 'abortTransaction:admin']);
  assert.deepEqual(await f.state(_id), before);
  await assertHealthy(f);
}

export async function overflowRollback(client: MongoClient, db: Db, concern: boolean) {
  const f = fixture(client, db, 'own_record', true, false);
  const seed = { _id: 'B', state: { count: 0 }, revision: 1, incarnation, ballast: '' };
  const value = 'small';
  const next = { ...seed, state: { count: 0, values: value }, revision: 2 };
  seed.ballast = pad(BSON.serialize(next).length, limit + 1);
  await f.seed('A');
  await f.views.insertOne(seed);
  await f.seedMembers(['A', 'B']);
  const raw = (id: string) => f.views.findOne<Buffer>({ _id: id }, { ...durable, raw: true });
  const before = [await raw('A'), await raw('B')];
  const { process } = f.dispatch({
    ...definition('own_record', false),
    joinStreams: [
      {
        aggregate: order,
        handlers: {
          fill(draft) {
            if (draft) draft.values = value;
          }
        }
      }
    ]
  });
  f.commands.length = 0;
  const run = () => updateReply(client, () => process(turn(0, order, orderSource, ['fill'])));
  const { outcome, reply } = await (concern ? withConcern(db, run) : run());
  assert.equal(outcome.status, 'terminal', JSON.stringify(outcome));
  assert.equal(reply.writeConcernError?.code, concern ? 64 : undefined);
  assert.equal(reply.nModified, 1);
  assert.equal(reply.writeErrors[0].index, 1);
  assert.equal(reply.writeErrors[0].code, 17419);
  requireTrace(
    f.commands.filter(({ commandName }) => commandName !== 'getMore'),
    ['find:engine', 'find:views', 'find:engine', 'commitTransaction:admin', 'update:views', 'abortTransaction:admin'],
    outcome.reason
  );
  assert.deepEqual(
    f.commands.at(-2)!.command.updates.map(({ q }: { q: { _id: string } }) => q._id),
    ['A', 'B']
  );
  assert.deepEqual([await raw('A'), await raw('B')], before);
  assert.equal(await f.engine.countDocuments(), 1);
  assert.deepEqual(await f.members(), ['A', 'B']);
  await assertHealthy(f);
}

export async function ambiguousOverflow(client: MongoClient, db: Db, retry: boolean) {
  const f = fixture(client, db, 'in_document', false, true);
  const seed = { _id, state: { count: 0 }, revision: 1, incarnation, ballast: '' };
  const next = { ...seed, state: { count: 1 }, revision: 2, sourceProgress: { [currentKey]: 0 } };
  seed.ballast = pad(BSON.serialize(next).length, limit + 1);
  await f.views.insertOne(seed);
  const { process } = f.dispatch(definition('in_document', true));
  const fault = retry ? { closeConnection: true } : { writeConcernError: { code: 64, errmsg: 'test concern' } };
  await db.admin().command({
    configureFailPoint: 'failCommand',
    mode: { times: retry ? 2 : 1 },
    data: { appName: 'redemeine-greenfield-owner', failCommands: ['update'], ...fault }
  });
  try {
    f.commands.length = 0;
    const { outcome, reply } = await updateReply(client, () => process(turn(0, order, orderSource, ['bump'])));
    assert.equal(reply.writeErrors[0].code, 17419);
    assert.equal(reply.writeConcernError?.code, retry ? undefined : 64);
    assert.equal(outcome.status, 'unresolved');
    assert.equal((await f.store.resolvePendingCommit()).status, 'unresolved');
    await assert.rejects(f.store.close(), /unresolved/);
    requireTrace(f.commands, ['find:views', ...Array(retry ? 3 : 1).fill('update:views')], 'only driver retries');
    for (const command of f.commands.slice(2)) sameOperation(f.commands[1]!, command);
    assert.deepEqual(await f.state(_id), seed);
  } finally {
    f.stopTracing();
    await db.admin().command({ configureFailPoint: 'failCommand', mode: 'off' });
  }
}

export async function inheritedDecoding(uri: string, db: Db) {
  const client = new MongoClient(uri, {
    raw: true,
    fieldsAsRaw: { state: true, sourceProgress: true },
    promoteValues: false,
    promoteLongs: false,
    bsonRegExp: false
  });
  const f = fixture(client, db, 'in_document', false, true);
  try {
    await f.views.insertOne({
      _id,
      state: { count: new Double(1) },
      revision: Long.ONE,
      incarnation,
      sourceProgress: { [currentKey]: Long.ZERO },
      retained: new BSONRegExp('(?i)server')
    });
    await f.store.loadProjectionSourceCommitSnapshot(
      {
        ...scope,
        sourceId: orderSource,
        progressPlacement: 'in_document',
        targetDocumentIds: [_id],
        routedMemberships: []
      },
      async ({ targets }) => {
        assert.deepEqual(targets.get(_id), { state: { count: 1 }, version: { revision: 1, incarnation }, sequence: 0 });
      }
    );
  } finally {
    await f.close();
    await client.close();
  }
}

export async function bulkStatementBoundary(client: MongoClient, db: Db, delta: number) {
  const f = fixture(client, db, 'own_record', false, true);
  const seed = { _id, state: { count: 0 }, revision: 1, incarnation };
  const statement = {
    q: { _id, revision: 1, incarnation },
    u: { $set: { state: { count: 0, values: '' }, revision: 2 } },
    collation: { locale: 'simple' },
    upsert: false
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
