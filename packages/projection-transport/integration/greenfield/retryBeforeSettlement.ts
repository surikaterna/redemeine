import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Document, MongoClient } from 'mongodb';
import type { GreenfieldProjectionService } from '../../src/greenfield';
import { failCommand } from './brokerFaults';
import { awaitEvidence, count, definition, type Fixture, marker, ORDER, viewRows, wire } from './fixture';
import { rabbitAckProxy, rabbitStartup, type RabbitWire } from './rabbitAckProxy';

function commandResults(f: Fixture, messageId: string) {
  assert.equal(f.trace.settled.length, 1);
  const { timing } = f.trace.settled[0]!;
  let previous = timing.received;
  const results = f.trace.drain().map(({ start, at, end, finishedAt }) => {
    assert(end && finishedAt !== undefined && previous <= at && at < finishedAt, 'Expected serial command completions');
    previous = finishedAt;
    const { commandName, command, databaseName } = start;
    assert.equal(databaseName, f.db.databaseName);
    const name = `${command[commandName]}.${commandName}`;
    if (commandName === 'find') {
      assert.equal(command.readConcern.level, 'majority');
      assert.equal(command.filter._id, ORDER.aggregateId);
    }
    if ('failure' in end) {
      assert('code' in end.failure && end.failure.code === 2);
      return `${name}:failed:${end.failure.code}`;
    }
    const reply = end.reply as Document;
    assert.equal(reply.ok, 1);
    if (commandName === 'update') {
      assert.equal(command.updates.length, 1);
      assert.equal(command.updates[0].q._id, ORDER.aggregateId);
      assert.equal(reply.writeConcernError, undefined);
      assert.equal(reply.writeErrors, undefined);
      assert.equal(reply.nModified, 1);
      assert.equal(command.writeConcern.j, true);
      return `${name}:${command.writeConcern.w}:j=${command.writeConcern.j}`;
    }
    return `${name}:ok`;
  });
  return { commands: results, originalId: timing.messageId === messageId, completedBeforeAck: previous < timing.settlementCall };
}

async function deliver(f: Fixture, service: GreenfieldProjectionService, proxy: RabbitWire, control: MongoClient, appName: string) {
  await service.start();
  await f.deadLetterQueue();
  assert.deepEqual(proxy.methods, rabbitStartup);
  const message = wire(0, 'bump');
  try {
    await failCommand(control, { times: 1 }, { appName, namespace: `${f.db.databaseName}.viewsQ`, failCommands: ['find'], errorCode: 2 });
    await f.publish(message);
    await awaitEvidence(() => service.paused ?? f.trace.settled[0], 'bounded retry settlement');
    assert.equal(service.paused, undefined);
    await awaitEvidence(() => proxy.methods[rabbitStartup.length], 'outgoing basic.ack');
    return commandResults(f, message.id);
  } finally {
    await failCommand(control, 'off');
  }
}

export async function retryBeforeSettlement(f: Fixture, control: MongoClient) {
  const mode = ['in_document', false] as const;
  const definitions = [definition(mode, 'direct', 'viewsP'), definition(mode, 'direct', 'viewsQ')];
  for (const registration of definitions) await viewRows(f.db, registration, ORDER.aggregateId);
  const proxy = await rabbitAckProxy(f.options.rabbitUrl, false);
  const appName = `retry-${randomUUID()}`;
  const pauses: string[] = [];
  let delivery;
  try {
    const service = await f.open(definitions, {
      mongoUri: `${f.options.mongoUri}&appName=${appName}`,
      rabbitUrl: proxy.url,
      maxAttempts: 2,
      retryBackoffMs: 25,
      observePause: ({ kind }) => {
        pauses.push(kind);
      }
    });
    try {
      delivery = await deliver(f, service, proxy, control, appName);
    } finally {
      await service.shutdown();
    }
  } finally {
    await proxy.close();
  }
  await f.mark(false);
  assert.deepEqual(
    f.trace.drain().map(({ start }) => start.commandName),
    ['endSessions']
  );
  assert.deepEqual(proxy.methods, [...rabbitStartup, '60.80', '20.40', '10.50']);
  assert.equal(proxy.connections, 1);
  assert.equal(proxy.dropped, 0);
  return {
    ...delivery,
    pauses,
    settlements: f.trace.settled.map(({ event, timing }) => ({ kind: event.kind, redelivered: timing.redelivered })),
    outgoing: proxy.methods.slice(rabbitStartup.length, -2),
    views: await Promise.all(definitions.map(async (d) => ({ count: await count(f.db, d), marker: await marker(f.db, d, ORDER.aggregateId) }))),
    depths: await Promise.all([f.queue, f.dead].map(async (queue) => (await f.rabbit.checkQueue(queue)).messageCount))
  };
}

export function requireRetryEvidence(observed: unknown) {
  assert.deepEqual(observed, {
    originalId: true,
    completedBeforeAck: true,
    commands: ['viewsP.find:ok', 'viewsP.update:majority:j=true', 'viewsQ.find:failed:2', 'viewsP.find:ok', 'viewsQ.find:ok', 'viewsQ.update:majority:j=true'],
    pauses: [],
    settlements: [{ kind: 'ack', redelivered: false }],
    outgoing: ['60.80'],
    views: [
      { count: 1, marker: 0 },
      { count: 1, marker: 0 }
    ],
    depths: [0, 0]
  });
  return observed;
}
