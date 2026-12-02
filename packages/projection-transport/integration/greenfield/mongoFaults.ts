import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { BSON, type CommandStartedEvent, type MongoClient } from 'mongodb';
import { pauseReplication } from '../../../projection-runtime-store-mongodb/integration/greenfield/topology';
import type { GreenfieldProjectionService } from '../../src/greenfield';
import { awaitEvidence, count, definition, type Fixture, keys, marker, type Mode, ORDER, ORDER_SOURCE, type Row, viewRows, wire } from './fixture';
import { gates } from './gates';
import { joinedMode, joinedRegistration, joinedState, seedJoined } from './joinedCausality';
import { type MongoWire, mongoWire } from './mongoWire';
import { requireCommands } from './trace';

type Fault = Awaited<ReturnType<typeof pauseReplication>>;
const request = { sourceId: ORDER_SOURCE, afterSequence: null, throughSequence: 0, maxCommits: 1, maxBytes: 8192 } as const;

function assertSameOperation(commands: readonly CommandStartedEvent[]) {
  const identity = ({ command }: CommandStartedEvent) => BSON.serialize({ lsid: command.lsid, txnNumber: command.txnNumber });
  assert(commands[0]?.command.lsid && commands[0].command.txnNumber !== undefined);
  for (const command of commands.slice(1)) assert.deepEqual(identity(command), identity(commands[0]));
}

async function lateState(f: Fixture, topology: Fault) {
  const local = topology.primary.db(f.db.databaseName).collection<Row>('views');
  await awaitEvidence(async () => (await local.findOne({ _id: ORDER.aggregateId }, { readConcern: { level: 'local' } }))?.state.count === 1
    ? true : undefined, 'original Mongo write locally visible');
}

export async function latePublication(f: Fixture, control: MongoClient, mode: Mode) {
  const registration = definition(mode, 'direct');
  const direct = mode[0] === 'in_document' && !mode[1];
  await viewRows(f.db, registration, ORDER.aggregateId);
  // The verifier must not wait on a collection-catalog lock held by the outstanding operation.
  // Mongo 6 can block a concurrent read of an engine collection first created in this write.
  if (mode[0] === 'own_record') await f.db.createCollection('engine');
  let fault: Promise<Fault> | undefined;
  const { primary } = await control.db('admin').command({ hello: 1 });
  const relay = await mongoWire(primary, () => {
    if (fault) return undefined;
    fault = pauseReplication(control);
    return fault.then(() => undefined);
  });
  try { await lateDuringTurn(f, mode, direct, relay.uri, () => fault); } finally { await relay.close(); }
}

async function lateDuringTurn(f: Fixture, mode: Mode, direct: boolean, mongoUri: string, fault: () => Promise<Fault> | undefined) {
  const registration = definition(mode, 'direct');
  const service = await f.open([registration], { timeoutMS: 6000, mongoUri });
  await service.start();
  let original: CommandStartedEvent[];
  try {
    await f.publish(wire(0, 'bump'));
    await awaitEvidence(() => service.paused, 'unresolved original mutation', 35_000);
    assert.equal(service.paused?.kind, 'unresolved', JSON.stringify(service.paused));
    assert.deepEqual(f.trace.settled, []);
    const topology = await fault();
    assert(topology);
    await lateState(f, topology);
    const oldPrimary = topology.primary.db(f.db.databaseName);
    assert.equal(await count(oldPrimary, registration), 0);
    assert.equal(await marker(oldPrimary, registration, ORDER.aggregateId), undefined);
    await service.stop();
    const mutation = f.trace.drain().map(({ start }) => start);
    assert(!mutation.some(({ command }) => command.find === 'changes'));
    if (direct) original = mutation.filter(({ commandName }) => commandName === 'update');
    else {
      const from = mutation.findIndex(({ commandName }) => commandName === 'update');
      assert(from !== -1);
      original = mutation.slice(from).filter(({ commandName }) => commandName === 'commitTransaction');
    }
    assertSameOperation(original);
    await f.publish(wire(1, 'bump'));
    await assert.rejects(service.start(), /resolve/);
    await assert.rejects(service.resumeDelivery(), /not established/);
    await assert.rejects(service.recover(request), /paused/);
    await assert.rejects(f.open([registration]), /owner active or unclean/);
    assert.deepEqual(f.trace.drain(), []);
  } finally {
    const topology = await fault();
    await topology?.resume().finally(() => topology.close());
  }
  await awaitEvidence(async () => (await marker(f.db, registration, ORDER.aggregateId)) === 0 || undefined, 'late majority publication');
  if (direct) {
    await assert.rejects(service.resolvePendingCommit(), /not established/);
    assert.deepEqual(f.trace.drain(), []); // No resubmission, even now that the marker is visible.
    await assert.rejects(service.shutdown(), /remains held/);
    await assert.rejects(f.open([registration]), /owner active or unclean/);
    await f.mark(true);
    return;
  }
  await service.resolvePendingCommit();
  const resolved = f.trace.drain().map(({ start }) => start);
  assert(resolved.length && resolved.every(({ commandName }) => commandName === 'commitTransaction'));
  assertSameOperation([...original, ...resolved]);
  await service.start();
  const replay = await awaitEvidence(() => f.trace.settled.shift(), 'same-owner replay after original commit proof');
  assert.equal(replay.event.kind, 'ack');
  assert(replay.timing.redelivered);
  const later = await awaitEvidence(() => f.trace.settled.shift(), 'later notification after proof');
  assert.equal(later.event.kind, 'ack');
  assert(!later.timing.redelivered);
  const operations = f.trace.drain();
  assert.equal(operations.filter(({ start }) => start.command.update === 'views').length, 1);
  assert.equal(await count(f.db, registration), 2);
  if (mode[1]) assert.equal(await f.db.collection('changes').countDocuments({}), 2);
  await service.shutdown();
}

function forkOwner(f: Fixture, duringUnknown: boolean, joined = false) {
  return fork(fileURLToPath(new URL('./ownerChild.ts', import.meta.url)), [], {
    execArgv: ['--import', 'tsx'],
    env: { ...process.env, TSX_TSCONFIG_PATH: 'tsconfig.integration.json',
      GREENFIELD_CHILD_OWNER: f.options.ownerDirectory, GREENFIELD_CHILD_QUEUE: f.queue,
      GREENFIELD_CHILD_JOINED: joined ? 'yes' : 'no',
      GREENFIELD_CHILD_KILL_AFTER_COMMIT: duringUnknown ? 'no' : 'yes' }
  });
}

export async function processDeath(f: Fixture, control: MongoClient, duringUnknown: boolean) {
  const registration = definition(['in_document', false], 'direct');
  await viewRows(f.db, registration, ORDER.aggregateId);
  const child = forkOwner(f, duringUnknown);
  const exit = once(child, 'exit');
  let topology: Fault | undefined;
  try {
    const [ready] = await Promise.race([once(child, 'message'), exit]);
    assert.equal(ready, 'ready');
    await assert.rejects(f.open([registration]), /owner active or unclean/);
    if (duringUnknown) topology = await pauseReplication(control);
    const message = wire(0, 'bump');
    await f.publish(message);
    if (topology) {
      await lateState(f, topology);
      assert.equal(await marker(f.db, registration, ORDER.aggregateId), undefined);
      child.kill('SIGKILL');
    }
    assert.deepEqual(await exit, [null, 'SIGKILL']);
    await f.mark(true);
    await assert.rejects(f.open([registration]), /owner active or unclean/);
    const requeued = await awaitEvidence(async () => (await f.rabbit.get(f.queue, { noAck: false })) || undefined, 'actual broker redelivery');
    assert(requeued.fields.redelivered);
    assert.deepEqual(requeued.content, message.body);
    f.rabbit.nack(requeued, false, true);
    assert.equal(await count(f.db, registration), topology ? 0 : 1);
  } finally {
    child.kill('SIGKILL');
    await exit;
    await topology?.resume().finally(() => topology?.close());
  }
  await awaitEvidence(async () => (await marker(f.db, registration, ORDER.aggregateId)) === 0 || undefined, 'original writes after client/process loss');
  assert.equal(await count(f.db, registration), 1);
  await assert.rejects(f.open([registration]), /owner active or unclean/);
}

export async function joinedLatePublication(f: Fixture, control: MongoClient) {
  await seedJoined(f);
  await f.db.createCollection('changes');
  let fault: Promise<Fault> | undefined;
  const { primary } = await control.db('admin').command({ hello: 1 });
  const relay = await mongoWire(primary, () => {
    if (fault) return undefined;
    fault = pauseReplication(control);
    return fault.then(() => undefined);
  });
  try {
    const service = await f.open([joinedRegistration], { mongoUri: relay.uri, timeoutMS: 6000 });
    const original = await blockJoinedPublication(f, service, () => fault);
    await resolveJoinedPublication(f, service, original, relay);
  } finally { await relay.close(); }
}

async function blockJoinedPublication(f: Fixture, service: GreenfieldProjectionService, fault: () => Promise<Fault> | undefined) {
  try {
    await service.start();
    await f.publish(wire(0, 'amended', { targets: ['A', 'C'] }));
    await awaitEvidence(() => service.paused, 'unresolved joined publication', 35_000);
    assert.equal(service.paused?.kind, 'unresolved', JSON.stringify(service.paused));
    assert.deepEqual(f.trace.settled, []);
    const topology = await fault();
    assert(topology);
    const localMembership = await topology.primary.db(f.db.databaseName).collection<Row>('engine').findOne(
      { _id: keys(joinedRegistration).member }, { readConcern: { level: 'local' } }
    );
    assert.deepEqual(localMembership?.targetDocumentIds, ['A', 'C']);
    await joinedState(f, ['A', 'B'], 0);
    await service.stop();
    const original = f.trace.drain().map(({ start }) => start);
    assert.deepEqual(original.slice(0, 7).map(({ commandName }) => commandName),
      ['find', 'find', 'find', 'find', 'update', 'update', 'insert']);
    const writes = original.slice(4);
    assertSameOperation(writes);
    assert(writes.length > 3 && writes.slice(3).every(({ commandName }) => commandName === 'commitTransaction'));
    await assert.rejects(service.resumeDelivery(), /not established/);
    await assert.rejects(f.open([joinedRegistration]), /owner active or unclean/);
    assert.deepEqual(f.trace.drain(), []);
    return writes;
  } finally {
    const topology = await fault();
    await topology?.resume().finally(() => topology.close());
  }
}

async function resolveJoinedPublication(
  f: Fixture, service: GreenfieldProjectionService, original: readonly CommandStartedEvent[], relay: MongoWire
) {
  await service.resolvePendingCommit();
  const resolved = f.trace.drain().map(({ start }) => start);
  assert(resolved.length && resolved.every(({ commandName }) => commandName === 'commitTransaction'));
  assertSameOperation([...original, ...resolved]);
  // The trace below is only for the broker redelivery, not the failed/resolve attempts.
  relay.exchanges.clear();
  f.trace.wire = relay;
  await service.start();
  const replay = await awaitEvidence(() => f.trace.settled.shift(), 'joined redelivery after original commit proof');
  assert.equal(replay.event.kind, 'ack');
  assert(replay.timing.redelivered);
  requireCommands(f.trace.sample(f.db.databaseName, replay.timing), gates(joinedMode).duplicateSailing);
  await joinedState(f, ['A', 'C'], 1);
  await service.shutdown();
}

export async function joinedProcessDeath(f: Fixture) {
  await seedJoined(f);
  const child = forkOwner(f, false, true);
  const exit = once(child, 'exit');
  try {
    const [ready] = await Promise.race([once(child, 'message'), exit]);
    assert.equal(ready, 'ready');
    const message = wire(0, 'amended', { targets: ['A', 'C'] });
    await f.publish(message);
    assert.deepEqual(await exit, [null, 'SIGKILL']);
    await f.mark(true);
    await assert.rejects(f.open([joinedRegistration]), /owner active or unclean/);
    const requeued = await awaitEvidence(async () => (await f.rabbit.get(f.queue, { noAck: false })) || undefined, 'joined broker redelivery');
    assert(requeued.fields.redelivered);
    assert.deepEqual(requeued.content, message.body);
    f.rabbit.nack(requeued, false, true);
    await joinedState(f, ['A', 'C'], 1);
  } finally {
    child.kill('SIGKILL');
    await exit;
  }
}
