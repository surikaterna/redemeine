import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { projectionUuidToBase64Url22 } from '@redemeine/projection-runtime-core';
import { BSON, type Document, type MongoClient } from 'mongodb';
import { failCommand } from './brokerFaults';
import { awaitEvidence, definition, type Fixture, keys, majority, ORDER, ORDER_SOURCE, type Row, type State, wire } from './fixture';

function assertRejection(f: Fixture, kind: 'direct' | 'plain', history: boolean, concern = false) {
  const commands = f.trace.drain();
  assert.deepEqual(
    commands.map(({ start }) => start.commandName),
    [...(kind === 'plain' ? ['find', 'find'] : []), 'find', 'update', ...(history ? ['abortTransaction'] : [])]
  );
  const event = commands.find(({ start }) => start.commandName === 'update')!;
  assert.equal(event.start.command.updates[0].u.$set['state.count'], 1);
  assert(event.end && 'reply' in event.end);
  const reply = event.end.reply as Document;
  assert.equal(reply.nModified, 0);
  assert.equal(reply.writeErrors[0].index, 0);
  assert.equal(reply.writeErrors[0].code, 17419);
  assert.equal(reply.writeConcernError?.code, concern ? 64 : undefined);
}

async function seedOverflow(f: Fixture, kind: 'direct' | 'plain', history: boolean) {
  const registration = definition(['in_document', history], kind);
  const _id = kind === 'direct' ? ORDER.aggregateId : 'A';
  const seed = { _id, state: { id: _id, count: 0 }, revision: 1, incarnation: randomUUID(), ballast: '' };
  const next = { ...seed, state: { id: _id, count: 1 }, revision: 2, sourceProgress: { [projectionUuidToBase64Url22(ORDER_SOURCE)]: 0 } };
  seed.ballast = 'x'.repeat(2 ** 24 + 1 - BSON.serialize(next).length);
  const views = f.db.collection<Row>('views');
  await views.insertOne(seed);
  if (kind === 'plain')
    await f.db.collection<Row>('engine').insertOne({
      _id: keys(registration).member,
      kind: 'members',
      targetDocumentIds: [_id]
    });
  return { registration, views, seed, _id };
}

async function assertDeadLetter(f: Fixture, message: ReturnType<typeof wire>) {
  assert.equal((await awaitEvidence(() => f.trace.settled.shift(), 'terminal rejection')).event.kind, 'permanent');
  const dead = await awaitEvidence(async () => (await f.rabbit.get(f.dead, { noAck: true })) || undefined, 'overflow dead letter');
  assert.deepEqual(dead.content, message.body);
  assert.deepEqual(f.trace.settled, []);
}

export async function overflowWithConcern(f: Fixture, control: MongoClient, kind: 'direct' | 'plain') {
  const { registration, views, seed, _id } = await seedOverflow(f, kind, true);
  let calls = 0;
  const handlers = {
    bump(state: State) {
      calls++;
      state.count++;
    }
  };
  const counted = {
    ...registration.definition,
    ...(kind === 'plain' ? { joinStreams: [{ aggregate: ORDER, handlers }] } : { fromStream: { aggregate: ORDER, handlers } })
  };
  const appName = 'greenfield-overflow-concern';
  const service = await f.open([{ ...registration, definition: counted }], { maxAttempts: 2, mongoUri: `${f.options.mongoUri}&appName=${appName}` });
  try {
    await service.start();
    await f.deadLetterQueue();
    await failCommand(control, { times: 1 }, { appName, failCommands: ['update'], writeConcernError: { code: 64, errmsg: 'test concern' } });
    const message = wire(0, 'bump');
    await f.publish(message);
    const pause = await awaitEvidence(() => service.paused, 'mixed transaction rejection');
    assert.equal(pause.kind, 'terminal');
    assert.equal(calls, 1);
    assertRejection(f, kind, true, true);
    await assertDeadLetter(f, message);
    assert.deepEqual(await views.findOne({ _id }, majority), seed);
    assert.equal(await f.db.collection('changes').countDocuments(), 0);
  } finally {
    await failCommand(control, 'off');
    await service.shutdown();
  }
  assert.equal((await f.rabbit.checkQueue(f.queue)).messageCount, 0);
}

export async function storedOverflow(f: Fixture, kind: 'direct' | 'plain', history: boolean) {
  const { registration, views, seed, _id } = await seedOverflow(f, kind, history);
  const service = await f.open([registration]);
  await service.start();
  await f.deadLetterQueue();
  const message = wire(0, 'bump');
  await f.publish(message);
  const pause = await awaitEvidence(() => service.paused, 'stored overflow pauses the owner');
  assert.equal(pause.kind, history ? 'terminal' : 'unresolved');
  assertRejection(f, kind, history);
  assert.deepEqual(await views.findOne({ _id }, majority), seed);
  assert.equal(await f.db.collection('changes').countDocuments(), 0);
  if (history) {
    await assertDeadLetter(f, message);
    await service.shutdown();
    return;
  }
  await service.stop();
  await assert.rejects(service.resolvePendingCommit(), /not established/);
  assert.deepEqual(f.trace.drain(), []);
  await assert.rejects(service.shutdown(), /remains held/);
  await assert.rejects(f.open([registration]), /owner active or unclean/);
  await f.mark(true);
  assert.deepEqual(f.trace.settled, []);
  assert.deepEqual(
    f.trace.drain().map(({ start }) => start.commandName),
    ['endSessions']
  );
  assert.equal(await f.rabbit.get(f.dead, { noAck: true }), false);
}
