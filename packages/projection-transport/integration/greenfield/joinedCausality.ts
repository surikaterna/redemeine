import assert from 'node:assert/strict';
import { type CommandStartedEvent, type Document, type MongoClient, Timestamp } from 'mongodb';
import { eventually, topologyClient } from '../../../projection-runtime-store-mongodb/integration/greenfield/topology';
import { decodeTapewormProjectionCommit } from '../../src/tapewormDecoder';
import { failCommand } from './brokerFaults';
import { awaitEvidence, count, definition, type Fixture, keys, majority, marker, members, ORDER, ORDER_SOURCE, type Row, viewRows, wire, wireFrom } from './fixture';
import { epochFence, gates, receive } from './gates';

export const joinedMode = ['own_record', true] as const;
export const joinedRegistration = definition(joinedMode, 'many');

export async function seedJoined(f: Fixture) {
  await viewRows(f.db, joinedRegistration, 'A', 'B', 'C');
  await f.db.collection<Row>('engine').insertOne({
    _id: keys(joinedRegistration).member, kind: 'members', targetDocumentIds: ['A', 'B']
  }, { writeConcern: { w: 'majority', journal: true } });
}

export async function joinedState(f: Fixture, targets: string[], applied: number) {
  assert.deepEqual(await members(f.db, joinedRegistration), targets);
  for (const id of ['A', 'B', 'C']) {
    assert.equal(await count(f.db, joinedRegistration, id), applied);
    assert.equal(await marker(f.db, joinedRegistration, id), applied ? applied - 1 : undefined);
  }
  assert.equal(await f.db.collection('changes').countDocuments({}, majority), applied);
}

export async function epochFailure(f: Fixture, control: MongoClient) {
  const appName = 'greenfield-joined-epoch-failure';
  await seedJoined(f);
  const service = await f.open([joinedRegistration], { mongoUri: `${f.options.mongoUri}&appName=${appName}` });
  await service.start();
  await failCommand(control, { times: 1 }, { appName, failCommands: ['find'], errorCode: 2 });
  try {
    await f.publish(wire(0, 'amended', { targets: ['A', 'C'] }));
    await awaitEvidence(() => service.paused, 'unavailable causal floor');
    assert.equal(service.paused?.kind, 'retry_exhausted');
    const [barrier, ...unexpected] = f.trace.drain();
    assert.equal(barrier?.start.command.readConcern.level, 'linearizable');
    assert.deepEqual(unexpected, []);
    assert.deepEqual(f.trace.settled, []);
    await joinedState(f, ['A', 'B'], 0);
  } finally {
    await failCommand(control, 'off');
    await service.shutdown();
  }
}

export async function readFailure(f: Fixture, control: MongoClient) {
  const appName = 'greenfield-joined-read-failure';
  await seedJoined(f);
  const service = await f.open([joinedRegistration], { mongoUri: `${f.options.mongoUri}&appName=${appName}` });
  await service.start();
  await receive(f, wire(0, 'amended', { targets: ['A', 'C'] }), [epochFence, ...gates(joinedMode).sailing]);
  // Skip the first full view read; fail the callback's subsequent _id-only presence read.
  await failCommand(control, { skip: 1 }, { appName, namespace: `${f.db.databaseName}.views`, failCommands: ['find'], errorCode: 2 });
  try {
    await f.publish(wire(0, 'attach', { target: 'B' }, true));
    await awaitEvidence(() => service.paused, 'joined read failure');
    assert.equal(service.paused?.kind, 'retry_exhausted');
    const reads = f.trace.drain();
    assert.deepEqual(reads.map(({ start }) => [start.commandName, start.command.find]),
      [['find', 'views'], ['find', 'engine'], ['find', 'engine'], ['find', 'views']]);
    assert.deepEqual(reads.at(-1)!.start.command.projection, { _id: 1 });
    const failed = reads.at(-1)?.end;
    assert(failed && 'failure' in failed);
    assert.deepEqual(f.trace.settled, []);
    await joinedState(f, ['A', 'C'], 1);
  } finally {
    await failCommand(control, 'off');
    await service.shutdown();
  }
}

async function stepDown(control: MongoClient, old: string) {
  const client = topologyClient(old);
  try {
    await client.db('admin').command({ replSetStepDown: 45, force: true, secondaryCatchUpPeriodSecs: 0 }).catch(() => undefined);
    const newPrimary = await eventually(async () => {
      const { primary, isWritablePrimary } = await control.db('admin').command({ hello: 1 });
      return isWritablePrimary && primary !== old ? primary as string : undefined;
    }, 'new primary for joined replay');
    await eventually(async () => {
      const { secondary, isWritablePrimary } = await client.db('admin').command({ hello: 1 });
      return secondary && !isWritablePrimary ? true : undefined;
    }, 'original primary is now a secondary');
    return newPrimary;
  } finally {
    await client.close();
  }
}

export async function joinedElectionAndHandoff(f: Fixture, control: MongoClient) {
  await seedJoined(f);
  const commands: CommandStartedEvent[] = [];
  const service = await f.open([joinedRegistration], {
    observeMongo: { ...f.trace.mongo, started(start) { commands.push(start); f.trace.mongo.started?.(start); } }
  });
  const first = wire(0, 'amended', { targets: ['A', 'C'] });
  const second = wire(1, 'amended', { targets: ['A', 'B'] });
  const empty = wireFrom({ ...ORDER, aggregateId: 'unbound-order' }, ORDER_SOURCE, 2, 'bump');
  const expected = gates(joinedMode);
  await service.start();
  await receive(f, first, [epochFence, ...expected.sailing]);
  const original = commands.find(({ command }) => command.find === 'views')!;
  const newPrimary = await stepDown(control, original.address);
  commands.length = 0;
  await receive(f, first, expected.duplicateSailing);
  await joinedState(f, ['A', 'C'], 1);
  await receive(f, second, expected.sailing);
  await receive(f, empty, expected.empty);
  assert(commands.every(({ address }) => address === newPrimary));
  for (const { commandName, command } of commands) {
    if (commandName !== 'find') continue;
    assert.deepEqual(command.lsid, original.command.lsid);
    assert(command.readConcern.afterClusterTime instanceof Timestamp);
  }
  await joinedState(f, ['A', 'B'], 2);
  await service.shutdown();
  f.trace.drain();
  await rejectPinnedSecondary(f, original.address, [second, empty, wire(3, 'amended', { targets: ['A', 'C'] })]);
  await handoffRecovery(f, second);
}

async function rejectPinnedSecondary(f: Fixture, secondary: string, messages: readonly ReturnType<typeof wire>[]) {
  for (const message of messages) await f.publish(message);
  const seed = `mongodb://${secondary}/`;
  for (const suffix of ['?replicaSet=greenfield&directConnection=true', '', '?loadBalanced=true']) {
    await assert.rejects(f.open([joinedRegistration], { mongoUri: seed + suffix }), /requires replica-set discovery/);
  }
  // Neither a duplicate, an empty route nor a would-be write even reached a consumer.
  const queue = await f.rabbit.checkQueue(f.queue);
  assert.equal(queue.consumerCount, 0);
  assert.equal(queue.messageCount, messages.length);
  for (const message of messages) {
    const delivery = await f.rabbit.get(f.queue, { noAck: false });
    assert(delivery && !delivery.fields.redelivered);
    assert.deepEqual(delivery.content, message.body);
    f.rabbit.ack(delivery);
  }
  assert.deepEqual(f.trace.drain(), []);
  assert.deepEqual(f.trace.settled, []);
  await joinedState(f, ['A', 'B'], 2);
  await f.mark(false);
}

async function handoffRecovery(f: Fixture, message: ReturnType<typeof wire>) {
  const decoded = decodeTapewormProjectionCommit(JSON.parse(message.body.toString()), message.id);
  assert.equal(decoded.status, 'valid');
  const successor = await f.open([joinedRegistration], { recoveryReader: {
    capability: { completeCommitBoundaries: true, unslicedCommitEvents: true },
    async readCompleteRange() {
      return { status: 'complete', commits: [{ commit: decoded.commit, encodedByteLength: message.body.length }],
        continuationAfterSequence: 1, hasMore: false, encodedByteLength: message.body.length };
    }
  } });
  await successor.recover({ sourceId: ORDER_SOURCE, afterSequence: 0, throughSequence: 1, maxCommits: 1, maxBytes: 8192 });
  const [bootstrap, ...replay] = f.trace.drain();
  assert.equal(bootstrap?.start.command.readConcern.level, 'linearizable');
  const end = bootstrap?.end;
  assert(end && 'reply' in end);
  const { operationTime } = end.reply as Document;
  assert(operationTime instanceof Timestamp);
  assert.deepEqual(replay.map(({ start }) => [start.commandName, start.command.find]),
    [['find', 'engine'], ['find', 'views'], ['find', 'engine']]);
  for (const { start: { command } } of replay) {
    assert.equal(command.readConcern.level, 'majority');
    assert(command.readConcern.afterClusterTime.greaterThanOrEqual(operationTime));
    assert.deepEqual(command.lsid, replay[0]!.start.command.lsid);
  }
  assert.deepEqual(f.trace.settled, []);
  await joinedState(f, ['A', 'B'], 2);
  await successor.resumeRecovered();
  await successor.shutdown();
  await f.mark(false);
}
