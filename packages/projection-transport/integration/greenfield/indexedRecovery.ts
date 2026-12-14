import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type CommandStartedEvent, MongoClient } from 'mongodb';
import type { TapewormProjectionCommit } from '../../src/tapewormDecoder';
import { createTapewormMongoCompleteCommitRangeReader } from '../../src/tapewormMongoRangeReader';
import { count, definition, type Fixture, type Mode, marker, ORDER, ORDER_SOURCE, PARTITION, required, viewRows } from './fixture';
import { gates, receive } from './gates';

const source = `tw_${PARTITION}_commits`;
const keys = { streamId: 1, commitSequence: 1 } as const;
const index = 'exact_source_range';
const interval = { sourceId: ORDER_SOURCE, afterSequence: null, throughSequence: 2, maxCommits: 3, maxBytes: 8192 };
type Service = Awaited<ReturnType<Fixture['open']>>;

function commit(commitSequence: number) {
  return {
    id: randomUUID(),
    streamId: ORDER_SOURCE,
    partitionId: PARTITION,
    commitSequence,
    events: [0, 1].map((offset) => ({
      ...ORDER,
      id: randomUUID(),
      type: 'bump',
      version: 2 * commitSequence + offset,
      timestamp: '2026-12-02T00:00:00Z',
      payload: {}
    }))
  } satisfies TapewormProjectionCommit;
}

function notification(row: ReturnType<typeof commit>) {
  return { id: row.id, body: Buffer.from(JSON.stringify(row)) };
}

function requireRange(commands: CommandStartedEvent[]) {
  const [list, find, ...rest] = commands.splice(0);
  assert.equal(list?.command.listIndexes, source);
  assert.equal(find?.command.find, source);
  assert.deepEqual(find.command.filter, { streamId: ORDER_SOURCE, commitSequence: { $gt: -1, $lte: interval.throughSequence } });
  assert.deepEqual(find.command.sort, new Map([['commitSequence', 1]]));
  assert.equal(find.command.hint, index);
  assert.equal(find.command.limit, interval.maxCommits + 1);
  assert.equal(find.command.batchSize, 1);
  for (const { commandName, command } of rest) {
    if (commandName === 'killCursors') continue;
    assert.equal(commandName, 'getMore');
    assert.equal(command.collection, source);
    assert.equal(command.batchSize, 1);
  }
}

async function rejectInputs(f: Fixture, service: Service, commands: CommandStartedEvent[]) {
  const rows = f.db.collection<TapewormProjectionCommit>(source);
  const final = commit(2);
  const duplicate = notification(final);
  await rows.insertMany([commit(0), commit(1), final]);
  const reject = async (label: string, badIndex = false, maxBytes = interval.maxBytes) => {
    const reason = badIndex ? /Exactly one usable Tapeworm/ : /full valid contiguous/;
    await assert.rejects(service.recover({ ...interval, maxBytes }), reason, label);
    if (badIndex) {
      const observed = commands.splice(0).map((event) => event.commandName);
      assert.deepEqual(observed, ['listIndexes']);
    } else requireRange(commands);
    await assert.rejects(service.resumeRecovered(), /No completed recovery/);
    await assert.rejects(service.start(), /resolve/);
    assert.equal(f.trace.commands.size, 0, label);
    assert.equal(f.measured?.mongo.connections, 0, label);
    assert.equal(f.measured?.rabbit.connections, 0, label);
    assert.deepEqual(f.trace.settled, []);
  };
  await reject('missing index', true);
  await rows.createIndex(keys, { name: index });
  await reject('non-unique index', true);
  await rows.dropIndex(index);
  await rows.createIndex(keys, { name: index, unique: true });
  await reject('oversized first commit', false, 1);
  await rows.deleteOne({ commitSequence: 1 });
  await reject('interior gap');
  await rows.insertOne(commit(1));
  const tail = { commitSequence: 2 };
  await rows.updateOne(tail, { $set: { partitionId: 'other' } });
  await reject('wrong partition');
  await rows.updateOne(tail, { $set: { partitionId: PARTITION, 'events.1.payload.large': 'x'.repeat(interval.maxBytes) } });
  await reject('over-budget final commit');
  await rows.updateOne(tail, { $unset: { 'events.1.payload': '' } });
  await reject('missing final payload');
  await rows.updateOne(tail, { $set: { 'events.1.payload': {}, 'events.1.id': final.events[0]!.id } });
  await reject('duplicate identity in final event');
  await rows.updateOne(tail, { $set: { events: final.events } });
  return duplicate;
}

export async function indexedRecovery(f: Fixture, mode: Mode) {
  assert(f.measured);
  const registration = definition(mode, 'direct');
  await viewRows(f.db, registration, ORDER.aggregateId);
  // Separate monitoring keeps fixture writes out of the reader's command evidence.
  const client = new MongoClient(required('REDEMEINE_MONGO_URI'), { monitorCommands: true, timeoutMS: 10_000 });
  const commands: CommandStartedEvent[] = [];
  client.on('commandStarted', (event) => commands.push(event));
  const collection = client.db(f.db.databaseName).collection<TapewormProjectionCommit>(source);
  const recoveryReader = createTapewormMongoCompleteCommitRangeReader({ collection, partitionId: PARTITION });
  const service = await f.open([registration], { recoveryReader });
  try {
    assert.deepEqual(commands, []);
    const duplicate = await rejectInputs(f, service, commands);
    const rows = f.db.collection<TapewormProjectionCommit>(source);
    const next = commit(3);
    const fresh = notification(next);
    await rows.insertOne(next);
    await service.recover(interval);
    requireRange(commands);
    assert.equal(recoveryReader.getQueryObservation().maxReturnedDocuments, 3);
    assert.equal(f.measured.rabbit.connections, 0);
    assert.deepEqual(f.trace.settled, []);
    assert.equal(await count(f.db, registration), 6);
    assert.equal(await marker(f.db, registration, ORDER.aggregateId), 2);
    await assert.rejects(service.start(), /resolve/);
    const applied = f.trace.drain().filter(({ start }) => start.command.update === registration.viewCollection);
    assert.equal(applied.length, 3);
    f.measured.mongo.exchanges.clear();
    await service.resumeRecovered();
    await service.start();
    await receive(f, duplicate, gates(mode).duplicate);
    assert.equal(await count(f.db, registration), 6);
    if (mode[1]) assert.equal(await f.db.collection('changes').countDocuments({}), 3);
    await receive(f, fresh, gates(mode).direct);
    assert.equal(await count(f.db, registration), 8);
    assert.equal(await marker(f.db, registration, ORDER.aggregateId), 3);
    assert.deepEqual(commands, [], 'ordinary delivery touched the source');
  } finally {
    await Promise.all([service.shutdown(), client.close()]);
  }
}
