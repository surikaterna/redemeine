import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { MongoClient, type CommandFailedEvent } from 'mongodb';
import { definition, fixture, majorityCommit, order, orderSource, requireTrace, sameOperation, turn } from './greenfield/fixture';

const uri = process.env.REDEMEINE_MONGO_URI;
assert(uri, 'REDEMEINE_MONGO_URI is required');
const client = new MongoClient(uri, { monitorCommands: true });
const db = client.db(`redemeine_projection_${Date.now()}`);
const f = fixture(client, db, 'in_document', true, true);
const dispatch = f.dispatch(definition('in_document', true));
const target = order.aggregateId;
const checks: string[] = [];

async function checkRetry() {
  let failures = 0;
  const monitor = ({ commandName }: CommandFailedEvent) => {
    if (commandName === 'commitTransaction') failures++;
  };
  await f.seed(target);
  await db.createCollection('changes');
  await db.admin().command({
    configureFailPoint: 'failCommand',
    mode: { times: 1 },
    data: { failCommands: ['commitTransaction'], closeConnection: true }
  });
  client.on('commandFailed', monitor);
  f.commands.length = 0;
  try {
    assert.equal((await dispatch.process(turn(0, order, orderSource, ['bump']))).status, 'completed');
  } finally {
    client.off('commandFailed', monitor);
  }
  assert.equal(failures, 1);
  requireTrace(f.commands, ['find:views', 'update:views', 'insert:changes', 'commitTransaction:admin', 'commitTransaction:admin']);
  sameOperation(f.commands[3]!, f.commands[4]!);
  majorityCommit(f.commands[3]!);
  assert.equal((await f.state(target))?.state.count, 1);
  assert.equal(await f.marker(target), 0);
  assert.equal(await f.changes.countDocuments(), 1);
  checks.push('unified-same-transaction-commit-retry');
  return failures;
}

async function checkRollback() {
  const before = await f.state(target);
  const history = await f.changes.find().toArray();
  await db.command({ collMod: 'changes', validator: { _id: { $exists: false } } });
  const input = turn(1, order, orderSource, ['bson']);
  f.commands.length = 0;
  assert.equal((await dispatch.process(input)).status, 'terminal');
  requireTrace(f.commands, ['find:views', 'update:views', 'insert:changes', 'abortTransaction:admin']);
  assert.deepEqual(await f.state(target), before);
  assert.deepEqual(await f.changes.find().toArray(), history);
  checks.push('unified-history-rejection-rolls-back-view-and-progress');
  await db.command({ collMod: 'changes', validator: {} });
  assert.equal((await dispatch.process(input)).status, 'completed');
  assert.deepEqual((await f.state(target))?.state, { count: 1, values: [{ 'a.b': 4, $ref: 'not-a-DBRef', 'a/b~c': '😀' }, null, Number.MAX_SAFE_INTEGER] });
  assert.equal(await f.marker(target), 1);
  assert.equal(await f.changes.countDocuments(), 2);
  checks.push('unified-portable-bson-after-repair');
  const repaired = await f.state(target);
  f.commands.length = 0;
  assert.equal((await dispatch.process(turn(2, order, orderSource, ['invalid']))).status, 'terminal');
  requireTrace(f.commands, ['find:views']);
  assert.deepEqual(await f.state(target), repaired);
  assert.equal(await f.changes.countDocuments(), 2);
  checks.push('unified-negative-zero-rejected-before-write');
}

try {
  const mongoVersion = (await db.admin().command({ buildInfo: 1 })).version;
  const driverUnknownCommitRetries = await checkRetry();
  await checkRollback();
  await f.close();
  assert(await db.dropDatabase());
  assert(!(await db.admin().listDatabases()).databases.some(({ name }) => name === db.databaseName));
  console.log(
    JSON.stringify({
      databaseName: db.databaseName,
      mongoVersion,
      driverVersion: createRequire(import.meta.url)('mongodb/package.json').version,
      driverUnknownCommitRetries,
      checks,
      cleanup: 'database-dropped'
    })
  );
} finally {
  await client.close();
}
