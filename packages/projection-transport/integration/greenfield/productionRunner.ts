import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { projectionGreenfieldMemberKey } from '@redemeine/projection-runtime-core';
import type { MongoClient } from 'mongodb';
import { failCommand } from './brokerFaults';
import { awaitEvidence, type Fixture, majority, ORDER, PARTITION, type Row, SAIL, SAIL_SOURCE, wire, wireFrom } from './fixture';
import { type MongoWire, mongoWire } from './mongoWire';
import { type RabbitWire, rabbitAckProxy, rabbitStartup } from './rabbitAckProxy';

async function reservePort() {
  const portReservation = createServer().listen(0, '127.0.0.1');
  await once(portReservation, 'listening');
  const address = portReservation.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => portReservation.close(() => resolve()));
  return address.port;
}

async function runner(
  f: Fixture,
  mongoUri: string,
  rabbitUrl = f.options.rabbitUrl,
  database = f.db.databaseName,
  entry = '../../examples/greenfield/main.ts',
  maxBytes?: number
) {
  const port = await reservePort();
  const child = spawn(process.execPath, [fileURLToPath(new URL(entry, import.meta.url))], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      REDEMEINE_OWNER_DIRECTORY: f.options.ownerDirectory,
      REDEMEINE_MONGO_URI: mongoUri,
      REDEMEINE_MONGO_DATABASE: database,
      REDEMEINE_RABBIT_URI: rabbitUrl,
      REDEMEINE_RABBIT_QUEUE: f.queue,
      REDEMEINE_PARTITION_ID: PARTITION,
      REDEMEINE_DEAD_LETTER_EXCHANGE: f.options.deadLetterExchange,
      REDEMEINE_DEAD_LETTER_ROUTING_KEY: f.dead,
      REDEMEINE_HEALTH_PORT: String(port),
      ...(maxBytes && { REDEMEINE_MAX_MESSAGE_BYTES: String(maxBytes) })
    }
  });
  let logs = '';
  child.stdout.on('data', (data) => {
    logs += String(data);
  });
  child.stderr.on('data', (data) => {
    logs += String(data);
  });
  const exit = once(child, 'close');
  return {
    child,
    exit,
    get logs() {
      return logs;
    },
    async health(path: '/live' | '/ready' = '/ready') {
      return fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(1000) });
    },
    async close() {
      child.kill('SIGKILL');
      await exit;
    }
  };
}

export async function runnerIngressRejections(f: Fixture) {
  const { mongo, rabbit } = f.measured!;
  const limit = f.options.maxMessageBytes;
  const owner = await runner(f, mongo.uri, rabbit.url, undefined, undefined, limit);
  try {
    await ready(owner);
    await f.deadLetterQueue();
    const wrong = wire(0, 'amended', { sailingIds: [], token: 'payload-secret' });
    wrong.body = Buffer.from(JSON.stringify({ ...JSON.parse(wrong.body.toString()), partitionId: 'private-partition' }));
    const cases = [
      ['malformed', { id: 'deadbeef-1111-4111-8111-111111111111', body: Buffer.from('{secret-body') }],
      ['oversize', { id: 'deadbeef-2222-4222-8222-222222222222', body: Buffer.alloc(limit + 1, 'secret') }],
      ['wrong_partition', wrong]
    ] as const;
    let expected = '';
    for (const [category, message] of cases) {
      await f.publish(message);
      const dead = await awaitEvidence(async () => (await f.rabbit.get(f.dead, { noAck: true })) || undefined, 'runner dead letter');
      assert.equal(dead.properties.messageId, message.id);
      assert.deepEqual(dead.content, message.body);
      expected += `projection-runner: rejected (${category})\n`;
      await awaitEvidence(() => owner.logs.length >= expected.length || undefined, 'runner rejection diagnostic');
      assert.equal(owner.logs, expected);
      await ready(owner);
    }
    assert.deepEqual(rabbit.methods, [...rabbitStartup, '60.120', '60.120', '60.120']);
    assert.equal(mongo.connections, 0);
    assert.deepEqual(await f.db.listCollections().toArray(), []);
    await publishAndAck(f, rabbit, wire(0, 'amended', { sailingIds: [] }), 1);
    assert.equal((await f.db.collection<Row>('order_summaries').findOne({ _id: ORDER.aggregateId }, majority))?.state.amendments, 1);
    await ready(owner);
    owner.child.kill('SIGTERM');
    assert.deepEqual(await owner.exit, [0, null], owner.logs);
    assert.equal(owner.logs, `${expected}projection-runner: signal\n`);
    for (const queue of [f.queue, f.dead]) assert.equal((await f.rabbit.checkQueue(queue)).messageCount, 0);
    await f.mark(false);
  } finally {
    await owner.close();
  }
}

export async function runnerOwnedAdmission(f: Fixture) {
  const { mongo, rabbit } = f.measured!;
  const open = () => runner(f, mongo.uri, rabbit.url, f.db.databaseName, './ownedRunnerChild.ts');
  for (const sequence of [0, 1]) {
    const owner = await open();
    try {
      await ready(owner);
      await publishAndAck(f, rabbit, wire(sequence, 'bump'), sequence + 1);
      owner.child.kill('SIGTERM');
      assert.deepEqual(await owner.exit, [0, null], owner.logs);
      if (sequence === 1) assert.match(owner.logs, /owned-admission enumerations: 0\b/);
      await f.mark(false);
      const commands = [...mongo.exchanges.values()].map(({ request }) => request.kind);
      assert.deepEqual(
        commands.filter((command) => command !== 'endSessions'),
        ['find', sequence === 0 ? 'insert' : 'update', 'insert', 'commitTransaction']
      );
      // The restarted process has its own driver request-ID counter.
      mongo.exchanges.clear();
    } finally {
      await owner.close();
    }
  }
  const view = await f.db.collection<Row>('views').findOne({ _id: ORDER.aggregateId }, majority);
  assert.deepEqual(view?.state, { count: 2, retained: { ownedAdmissionSentinel: true } });
  assert.equal(view?.revision, 2);
  const receipt = await f.db.collection<Row>('changes').findOne({ commitSequence: 1 }, majority);
  assert.deepEqual(receipt?.targets[0].transitions[0].patch, [{ op: 'replace', path: '/count', value: 2 }]);
}

async function ready(owner: Awaited<ReturnType<typeof runner>>) {
  await awaitEvidence(async () => {
    assert.equal(owner.child.exitCode, null, owner.logs);
    const response = await owner.health().catch(() => undefined);
    if (response?.status !== 200) return undefined;
    assert.deepEqual(await response.json(), { phase: 'ready' });
    return true;
  }, 'production runner ready');
}

export async function runnerRejectsInvalidDatabase(f: Fixture) {
  const { mongo, rabbit } = f.measured!;
  await f.rabbit.assertQueue(f.queue, { durable: true, deadLetterExchange: f.options.deadLetterExchange, deadLetterRoutingKey: f.dead });
  const owner = await runner(f, mongo.uri, rabbit.url, 'invalid/name');
  try {
    await awaitEvidence(() => owner.child.exitCode !== null || rabbit.connections > 0 || undefined, 'runner refused invalid database');
    if (rabbit.connections) {
      await ready(owner);
      assert.fail(`Invalid database reached /ready=200 with ${(await f.rabbit.checkQueue(f.queue)).consumerCount} Rabbit consumer(s)`);
    }
    assert.deepEqual(await owner.exit, [2, null], owner.logs);
    assert.equal(owner.logs, 'projection-runner: invalid_config (REDEMEINE_MONGO_DATABASE)\n');
    assert.equal(rabbit.connections, 0);
    assert.equal((await f.rabbit.checkQueue(f.queue)).consumerCount, 0);
    assert.equal(mongo.connections, 0);
    await f.mark(false);
  } finally {
    await owner.close();
  }
}

async function publishAndAck(f: Fixture, rabbit: RabbitWire, message: ReturnType<typeof wire>, acks: number) {
  await f.publish(message);
  await awaitEvidence(() => rabbit.methods.filter((method) => method === '60.80').length === acks || undefined, 'runner ACK');
}

async function assertManifests(f: Fixture, expected: readonly string[], amendments: number) {
  const member = projectionGreenfieldMemberKey({ projectionName: 'sailingManifest', projectionGeneration: 'v1' }, ORDER);
  assert.deepEqual((await f.db.collection<Row>('engine').findOne({ _id: member }, majority))?.targetDocumentIds, expected);
  for (const id of ['A', 'B', 'C']) {
    assert.deepEqual((await f.db.collection<Row>('sailing_manifests').findOne({ _id: id }, majority))?.state, {
      id,
      orderIds: expected.includes(id) ? [ORDER.aggregateId] : []
    });
  }
  assert.equal((await f.db.collection<Row>('order_summaries').findOne({ _id: ORDER.aggregateId }, majority))?.state.amendments, amendments);
}

async function assertReadyAndApplyFirstAmendment(f: Fixture, owner: Awaited<ReturnType<typeof runner>>, rabbit: RabbitWire, mongo: MongoWire) {
  await ready(owner);
  const live = await owner.health('/live');
  assert.deepEqual(await live.json(), { phase: 'ready' });
  assert.equal(mongo.connections, 0);
  assert.deepEqual(rabbit.methods, rabbitStartup);
  for (const [i, aggregateId] of ['A', 'B', 'C'].entries()) {
    await publishAndAck(f, rabbit, wireFrom({ ...SAIL, aggregateId }, SAIL_SOURCE, i, 'scheduled'), i + 1);
  }
  await publishAndAck(f, rabbit, wire(0, 'amended', { sailingIds: ['A', 'B'] }), 4);
  assert.deepEqual(rabbit.methods, [...rabbitStartup, '60.80', '60.80', '60.80', '60.80']);
  await assertManifests(f, ['A', 'B'], 1);
}

export async function runnerPeerLoss(f: Fixture) {
  const rabbit = await rabbitAckProxy(f.options.rabbitUrl);
  const owner = await runner(f, f.options.mongoUri, rabbit.url);
  try {
    await ready(owner);
    await f.publish(wire(0, 'amended', { sailingIds: [] }));
    assert.deepEqual(await owner.exit, [1, null], owner.logs);
    assert.equal(owner.logs, 'projection-runner: channel_lost\n');
    assert.equal(rabbit.dropped, 1);
    assert.equal(rabbit.connections, 1);
    await f.mark(false);
  } finally {
    await owner.close();
    await rabbit.close();
  }
}

export async function runnerDeliveryAndDrain(f: Fixture, control: MongoClient) {
  const { hosts } = await control.db('admin').command({ hello: 1 });
  const gate = deferred();
  const blocked = deferred();
  let block = false;
  const mongo = await mongoWire(hosts, () => {
    if (!block) return undefined;
    blocked.resolve();
    return gate.promise;
  });
  const rabbit = await rabbitAckProxy(f.options.rabbitUrl, false);
  const owner = await runner(f, mongo.uri, rabbit.url);
  try {
    await assertReadyAndApplyFirstAmendment(f, owner, rabbit, mongo);
    block = true;
    await f.publish(wire(1, 'amended', { sailingIds: ['A', 'C'] }));
    await Promise.race([blocked.promise, owner.exit.then(() => assert.fail(owner.logs))]);
    await f.publish(wire(2, 'amended', { sailingIds: ['B'] }));
    owner.child.kill('SIGTERM');
    await awaitEvidence(async () => {
      const response = await owner.health();
      if (response.status !== 503) return undefined;
      assert.deepEqual(await response.json(), { phase: 'draining' });
      return true;
    }, 'runner not ready while draining');
    await f.mark(true);
    gate.resolve();
    assert.deepEqual(await owner.exit, [0, null], owner.logs);
    assert.equal(owner.logs, 'projection-runner: signal\n');
    await assertManifests(f, ['A', 'C'], 2);
    assert.equal((await f.rabbit.checkQueue(f.queue)).messageCount, 1);
    await f.mark(false);
  } finally {
    gate.resolve();
    await owner.close();
    await Promise.all([mongo.close(), rabbit.close()]);
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export async function runnerPause(f: Fixture, control: MongoClient, unresolved: boolean) {
  const rabbit = f.measured!.rabbit;
  const owner = await runner(f, `${f.options.mongoUri}&appName=production-runner-fault`);
  try {
    await ready(owner);
    if (unresolved) {
      await publishAndAck(f, rabbit, wire(0, 'amended', { sailingIds: [] }), 1);
      await failCommand(control, 'alwaysOn', {
        appName: 'production-runner-fault',
        failCommands: ['update'],
        writeConcernError: { code: 64, errmsg: 'sensitive-driver-diagnostic' }
      });
    }
    await f.publish(wire(1, 'amended', unresolved ? { sailingIds: [] } : { sailingIds: 'sensitive-payload' }));
    assert.deepEqual(await owner.exit, [unresolved ? 4 : 3, null], owner.logs);
    assert.equal(owner.logs, unresolved ? 'projection-runner: shutdown_failed (unresolved)\n' : 'projection-runner: paused (terminal)\n');
    await f.mark(unresolved, !unresolved);
    const successor = await runner(f, f.options.mongoUri);
    try {
      assert.deepEqual(await successor.exit, [unresolved ? 1 : 3, null], successor.logs);
      assert.equal(rabbit.connections, 1);
      await f.mark(unresolved, !unresolved);
    } finally {
      await successor.close();
    }
  } finally {
    await owner.close();
    if (unresolved) await failCommand(control, 'off');
  }
}
