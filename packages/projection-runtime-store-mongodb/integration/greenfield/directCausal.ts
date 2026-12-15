import assert from 'node:assert/strict';
import type { CommandStartedEvent, Db, MongoClient } from 'mongodb';
import { MongoGreenfieldProjectionStore } from '../../src';
import { definition, fixture, majorityCommit, order, orderSource, requireTrace, sameOperation, scope, turn } from './fixture';

function requireCausalReads(commands: readonly CommandStartedEvent[]) {
  const [view, cursor] = commands;
  for (const { command } of [view!, cursor!]) {
    assert.equal(command.readConcern.level, 'majority');
    assert(command.readConcern.afterClusterTime, 'view and cursor reads need a causal floor');
    assert.equal(command.autocommit, undefined);
    assert.equal(command.startTransaction, undefined);
    assert.equal(command.$readPreference?.mode ?? 'primary', 'primary');
  }
  assert.deepEqual(view!.command.lsid, cursor!.command.lsid);
  assert(cursor!.command.readConcern.afterClusterTime.greaterThanOrEqual(view!.command.readConcern.afterClusterTime));
}

function requireBarrier({ command }: CommandStartedEvent) {
  assert.deepEqual(command.filter, { _id: '__greenfield_causal_epoch__' });
  assert.deepEqual(command.readConcern, { level: 'linearizable' });
  assert.equal(command.$readPreference?.mode ?? 'primary', 'primary');
}

export async function directCausalCases(client: MongoClient, db: Db, history: boolean) {
  const f = fixture(client, db, 'own_record', history, true);
  const open = () =>
    MongoGreenfieldProjectionStore.forExclusiveSerializedOwner({
      client,
      database: db.databaseName,
      projections: [{ ...scope, viewCollection: 'views', directOnly: true, ...(history && { changesCollection: 'changes' }) }]
    });
  const input = turn(0, order, orderSource, ['bump']);
  const increment = definition('own_record', true);
  await f.seed(order.aggregateId);
  await applyFirstTurn(open(), f, increment, input, history, db);
  const next = open();
  try {
    f.commands.length = 0;
    assert.equal((await f.dispatch(increment, next).process(input)).status, 'completed');
    requireTrace(f.commands, ['find:engine', 'find:views', 'find:engine'], 'clean handoff must re-establish epoch before acknowledging replay');
    requireBarrier(f.commands[0]!);
    requireCausalReads(f.commands.slice(1));
    assert.equal(await f.marker(order.aggregateId), 0);
    assert.equal((await f.state(order.aggregateId))?.revision, 2);
    assert.equal(await f.changes.countDocuments(), Number(history));
  } finally {
    await next.close();
    await f.close();
  }
}

async function applyFirstTurn(
  store: MongoGreenfieldProjectionStore,
  f: ReturnType<typeof fixture>,
  increment: ReturnType<typeof definition>,
  input: ReturnType<typeof turn>,
  history: boolean,
  db: Db
) {
  try {
    const { process } = f.dispatch(increment, store);
    requireTrace(f.commands, [], 'owner construction performs no probe');
    if (history) await failBarrier(f, db, process, input);
    assert.equal((await process(input)).status, 'completed');
    requireTrace(f.commands, [
      'find:engine',
      'find:views',
      'find:engine',
      'update:views',
      'update:engine',
      ...(history ? ['insert:changes'] : []),
      'commitTransaction:admin'
    ]);
    requireBarrier(f.commands[0]!);
    requireCausalReads(f.commands.slice(1, 3));
    const commit = f.commands.at(-1)!;
    majorityCommit(commit);
    for (const write of f.commands.slice(3, -1)) sameOperation(write, commit);
    f.commands.length = 0;
    assert.equal((await process(input)).status, 'completed');
    requireTrace(f.commands, ['find:views', 'find:engine'], 'warm replays should not pay epoch or commit round trips');
    requireCausalReads(f.commands);
  } finally {
    await store.close();
  }
}

async function failBarrier(
  f: ReturnType<typeof fixture>,
  db: Db,
  process: ReturnType<ReturnType<typeof fixture>['dispatch']>['process'],
  input: ReturnType<typeof turn>
) {
  const admin = db.admin();
  await admin.command({
    configureFailPoint: 'failCommand',
    mode: { times: 1 },
    data: {
      appName: 'redemeine-greenfield-owner',
      failCommands: ['find'],
      errorCode: 2
    }
  });
  try {
    assert.equal((await process(input)).status, 'retryable');
    requireTrace(f.commands, ['find:engine'], 'a failed epoch must not read decision data or write');
    assert.equal(await f.marker(order.aggregateId), undefined);
    f.commands.length = 0;
  } finally {
    await admin.command({ configureFailPoint: 'failCommand', mode: 'off' });
  }
}
