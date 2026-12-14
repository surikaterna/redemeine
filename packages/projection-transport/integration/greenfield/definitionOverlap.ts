import assert from 'node:assert/strict';
import { BSON, type CommandStartedEvent, type MongoClient } from 'mongodb';
import { failCommand } from './brokerFaults';
import { awaitEvidence, count, definition, type Fixture, type Mode, marker, ORDER, viewRows, wire } from './fixture';
import { mongoWire } from './mongoWire';

function pair(mode: Mode) {
  const p = definition(['in_document', mode[1]], 'direct', 'viewsP');
  const q = definition(mode, 'direct', 'viewsQ');
  return [p, mode[1] ? { ...q, projectionChanges: 'changesQ' } : q];
}

export async function partialOverlap(f: Fixture, control: MongoClient, mode: Mode) {
  const definitions = pair(mode);
  for (const entry of definitions) await viewRows(f.db, entry, ORDER.aggregateId);
  const appName = 'overlap-partial';
  const service = await f.open(definitions, { definitionWidth: 2, mongoUri: `${f.options.mongoUri}&appName=${appName}` });
  await service.start();
  await failCommand(control, 'alwaysOn', { appName, namespace: `${f.db.databaseName}.viewsP`, failCommands: ['find'], errorCode: 2 });
  try {
    await f.publish(wire(0, 'bump'));
    await awaitEvidence(() => service.paused, 'first sibling failed');
    assert.equal(service.paused?.kind, 'retry_exhausted');
    await service.stop();
    assert.equal(f.trace.settled.length, 0);
    assert.equal(await count(f.db, definitions[0]!), 0);
    assert.equal(await count(f.db, definitions[1]!), 1);
    assert.equal(await marker(f.db, definitions[1]!, ORDER.aggregateId), 0);
  } finally {
    await failCommand(control, 'off');
  }
  await service.resumeDelivery();
  await service.start();
  const replay = await awaitEvidence(() => f.trace.settled.shift(), 'partial replay');
  assert.equal(replay.event.kind, 'ack');
  assert(replay.timing.redelivered);
  await service.stop();
  const commands = f.trace.drain();
  for (const entry of definitions) {
    assert.equal(await count(f.db, entry), 1);
    assert.equal(await marker(f.db, entry, ORDER.aggregateId), 0);
    assert.equal(commands.filter(({ start }) => start.command.update === entry.viewCollection).length, 1);
    if (entry.projectionChanges) assert.equal(await f.db.collection(entry.projectionChanges).countDocuments(), 1);
  }
  await service.shutdown();
}

export function identity({ command }: CommandStartedEvent) {
  assert(command.lsid && command.txnNumber !== undefined);
  return Buffer.from(BSON.serialize({ lsid: command.lsid, txnNumber: command.txnNumber })).toString('hex');
}

/** Neither update reaches Mongo until both are on the wire, on distinct sessions. */
export async function uncertainPair(f: Fixture, control: MongoClient) {
  const definitions = pair(['in_document', true]);
  for (const entry of definitions) {
    await viewRows(f.db, entry, ORDER.aggregateId);
    await f.db.createCollection(entry.projectionChanges!);
  }
  const { primary } = await control.db('admin').command({ hello: 1 });
  let arrivals = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const relay = await mongoWire(primary, () => {
    arrivals++;
    return gate;
  });
  const appName = 'overlap-unknown';
  const service = await f.open(definitions, { definitionWidth: 2, mongoUri: `${relay.uri}&appName=${appName}` });
  try {
    await service.start();
    await failCommand(control, 'alwaysOn', { appName, failCommands: ['commitTransaction'], writeConcernError: { code: 64, errmsg: 'lost proof' } });
    try {
      await f.publish(wire(0, 'bump'));
      await awaitEvidence(() => arrivals === 2 || undefined, 'both updates outstanding');
      assert.equal(f.trace.settled.length, 0);
      release();
      await awaitEvidence(() => service.paused, 'unknown pair');
      assert.equal(service.paused?.kind, 'unresolved');
      await service.stop();
      await assert.rejects(service.start(), /resolve/);
      await assert.rejects(service.resumeDelivery(), /not established/);
      await assert.rejects(service.resolvePendingCommit(), /not established/);
      await assert.rejects(f.open(definitions), /owner active or unclean/);
      assert.equal(f.trace.settled.length, 0);
    } finally {
      release();
      await failCommand(control, 'off');
    }
    await provePair(f, service, definitions);
  } finally {
    await relay.close();
  }
}

async function provePair(f: Fixture, service: Awaited<ReturnType<Fixture['open']>>, definitions: ReturnType<typeof pair>) {
  const original = f.trace.drain().map(({ start }) => start);
  const updates = original.filter(({ commandName }) => commandName === 'update');
  assert.equal(updates.length, 2);
  assert.notDeepEqual(updates[0]!.command.lsid, updates[1]!.command.lsid);
  await service.resolvePendingCommit();
  const proof = f.trace.drain().map(({ start }) => start);
  assert(proof.every(({ commandName }) => commandName === 'commitTransaction'));
  assert.deepEqual(proof.map(identity).sort(), updates.map(identity).sort());
  await service.start();
  const replay = await awaitEvidence(() => f.trace.settled.shift(), 'resolved replay');
  assert.equal(replay.event.kind, 'ack');
  assert(replay.timing.redelivered);
  await service.stop();
  const reads = f.trace.drain();
  assert.equal(reads.length, 2);
  for (const { start } of reads) {
    assert.equal(start.commandName, 'find');
    assert(start.command.readConcern.afterClusterTime);
  }
  for (const entry of definitions) {
    assert.equal(await count(f.db, entry), 1);
    assert.equal(await f.db.collection(entry.projectionChanges!).countDocuments(), 1);
  }
  await service.shutdown();
}

export async function coldSharedEngine(f: Fixture) {
  const definitions = ['viewsP', 'viewsQ'].map((name) => definition(['own_record', false], 'direct', name));
  const service = await f.open(definitions, { definitionWidth: 2 });
  await service.start();
  await f.publish(wire(0, 'bump'));
  const result = await awaitEvidence(() => service.paused ?? f.trace.settled.shift()?.event, 'cold engine');
  assert.equal(result.kind, 'ack');
  await service.stop();
  const commands = f.trace.drain().map(({ start }) => start.command);
  const second = commands.findIndex(({ find }) => find === 'viewsQ');
  assert(second > 0 && commands[second - 1]!.commitTransaction);
  for (const entry of definitions) {
    assert.equal(await count(f.db, entry), 1);
    assert.equal(await marker(f.db, entry, ORDER.aggregateId), 0);
  }
  await service.shutdown();
}
