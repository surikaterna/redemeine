import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { runGreenfieldProjectionRunner } from '@redemeine/projection-transport/runner';
import { connect } from 'amqplib';
import { BSON } from 'mongodb';

async function configure(options) {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  Object.assign(process.env, {
    REDEMEINE_OWNER_DIRECTORY: options.ownerDirectory,
    REDEMEINE_MONGO_DATABASE: options.database,
    REDEMEINE_RABBIT_QUEUE: options.queue,
    REDEMEINE_PARTITION_ID: options.partitionId,
    REDEMEINE_DEAD_LETTER_EXCHANGE: options.deadLetterExchange,
    REDEMEINE_DEAD_LETTER_ROUTING_KEY: options.deadLetterRoutingKey,
    REDEMEINE_HEALTH_PORT: String(port)
  });
  return `http://127.0.0.1:${port}/ready`;
}

async function until(check) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail('Installed runner did not reach expected state.');
}

async function verifyReads(db) {
  const rows = await db
    .collection('system.profile')
    .find({ 'command.find': { $in: ['views', 'engine', 'producer'] } })
    .toArray();
  const finds = rows.map(({ command }) => command);
  assert.equal(finds.shift().readConcern.level, 'linearizable');
  const index = finds.findIndex(({ find }) => find === 'producer');
  assert(index > 0);
  const observation = ({ find, filter, lsid, readConcern, autocommit }) => {
    assert.equal(readConcern.level, 'majority');
    assert(readConcern.afterClusterTime);
    assert.equal(autocommit, undefined);
    return { find, filter, lsid };
  };
  const before = finds.slice(0, index).map(observation);
  assert.deepEqual(new Set(before.map(({ find }) => find)), new Set(['engine', 'views']));
  assert.deepEqual(finds.slice(index + 1, index * 2 + 1).map(observation), before);
}

async function ready(url) {
  await until(() =>
    fetch(url).then(
      (response) => response.ok,
      () => false
    )
  );
}

async function exercise(options, db, admin, url, nearLimit) {
  await ready(url);
  assert.equal((await admin.checkQueue(options.queue)).consumerCount, 1);
  const id = randomUUID();
  const event = {
    id: randomUUID(),
    version: 1,
    aggregateType: 'Board',
    aggregateId: 'A',
    type: 'attach',
    payload: { order: 'order-1' },
    timestamp: '2026-12-02T00:00:00Z'
  };
  const body = { id, partitionId: options.partitionId, streamId: randomUUID(), commitSequence: 0, events: [event] };
  admin.sendToQueue(options.queue, Buffer.from(JSON.stringify(body)), { messageId: id, persistent: true });
  await admin.waitForConfirms();
  if (nearLimit) return retainedEdge(options, db, admin, body);
  await until(
    async () =>
      (await db.collection('changes').findOne({}, { readConcern: { level: 'majority' } }))?.targets[0].transitions[0].joinSeeds[0].seedName === 'Order'
  );
  await verifyReads(db);
  assert.deepEqual((await db.collection('views').findOne({ _id: 'A' })).state, { value: 42 });
}

async function retainedEdge(options, db, admin, first) {
  const engine = db.collection('engine');
  const cursor = (sequence) => until(() => engine.findOne({ kind: 'cursor', sequence }, { readConcern: { level: 'majority' } }));
  await cursor(0);
  const seeded = { kind: 'members', 'seeds.0': { $exists: true } };
  const proof = await engine.findOne(seeded);
  assert.equal(proof.seeds[0].provenance.aggregateId, 'order-1');
  const [event] = first.events;
  for (const sequence of [1, 2]) {
    const next = { ...event, id: randomUUID(), version: sequence + 1, payload: { ...event.payload, noop: sequence === 2 } };
    const body = { ...first, id: randomUUID(), commitSequence: sequence, events: [next] };
    admin.sendToQueue(options.queue, Buffer.from(JSON.stringify(body)), { messageId: body.id, persistent: true });
    await admin.waitForConfirms();
    await cursor(sequence);
    assert.deepEqual(await engine.findOne(seeded), proof);
  }
  const raw = await db.collection('views').findOne({ _id: 'A' }, { raw: true });
  assert.equal(raw.length, 16777187);
  const { state, incarnation, revision } = BSON.deserialize(raw);
  assert.equal(revision, 3);
  assert.equal(state.value, 43);
  const q = { _id: 'A', revision: 1, incarnation };
  const bytes = (u) => BSON.serialize({ q, u, upsert: false, collation: { locale: 'simple' } }).length;
  assert.equal(bytes({ $set: { state, revision: 2 } }), 16777272);
  const rows = await db
    .collection('system.profile')
    .find({ ns: `${options.database}.views`, op: 'update' })
    .toArray();
  const updates = rows.map(({ command }) => command.u);
  assert.deepEqual(
    rows.map(({ command }) => command.q),
    [q, { ...q, revision: 2 }]
  );
  assert.deepEqual(updates, [{ $set: { 'state.value': 43, revision: 2 } }, { $set: { revision: 3 } }]);
  assert.equal(bytes(updates[0]), 186);
}

// Sever the installed runner's real peer connection without touching the admin channel.
async function relay(url) {
  const uri = new URL(url);
  const sockets = new Set();
  const server = createServer((client) => {
    const broker = createConnection({ host: uri.hostname, port: Number(uri.port) });
    sockets.add(client).add(broker);
    for (const socket of [client, broker]) {
      socket.on('error', () => socket.destroy());
      socket.once('close', () => {
        client.destroy();
        broker.destroy();
      });
    }
    client.pipe(broker).pipe(client);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const local = new URL(url);
  local.hostname = '127.0.0.1';
  local.port = String(server.address().port);
  process.env.REDEMEINE_RABBIT_URI = local.href;
  return () => {
    server.close();
    for (const socket of sockets) socket.destroy();
    return sockets.size;
  };
}

async function stop(exit, disconnect) {
  const sockets = disconnect?.();
  if (!disconnect) process.emit('SIGTERM');
  const timer = setTimeout(() => process.emit('SIGTERM'), 5000);
  try {
    assert.equal(await exit, disconnect ? 1 : 0);
    if (disconnect) assert.equal(sockets, 2);
  } finally {
    clearTimeout(timer);
  }
}

export async function installedRunner(options, db, losePeer, nearLimit) {
  const url = await configure(options);
  const rabbit = await connect(options.rabbitUrl);
  try {
    const admin = await rabbit.createConfirmChannel();
    await db.collection('producer').insertOne({ _id: 'order-1', state: { lower: { total: 41 } } });
    // Server-side trace in this disposable database only; no runner instrumentation.
    await db.command({ profile: 2 });
    const disconnect = losePeer ? await relay(options.rabbitUrl) : undefined;
    const quarantine = `${options.queue}.quarantine`;
    if (nearLimit) {
      await admin.assertExchange(options.deadLetterExchange, 'direct', { durable: true });
      await admin.assertQueue(quarantine, { durable: true });
      await admin.bindQueue(quarantine, options.deadLetterExchange, options.deadLetterRoutingKey);
    }
    const exit = runGreenfieldProjectionRunner(options.definitions);
    try {
      const check = losePeer ? ready(url) : exercise(options, db, admin, url, nearLimit);
      await Promise.race([check, exit.then((code) => assert.fail(`Runner exited early: ${code}`))]);
    } finally {
      await stop(exit, disconnect);
    }
    await until(async () => (await admin.checkQueue(options.queue)).consumerCount === 0);
    assert.equal((await admin.checkQueue(options.queue)).messageCount, 0);
    if (nearLimit) {
      assert.equal((await admin.checkQueue(quarantine)).messageCount, 0);
      assert(!(await readdir(options.ownerDirectory)).includes('projection-owner.paused'));
      await admin.deleteQueue(quarantine);
    }
    await admin.deleteQueue(options.queue);
    await admin.deleteExchange(options.deadLetterExchange);
  } finally {
    await rabbit.close();
    await db.command({ profile: 0 });
    await db.dropDatabase();
  }
}
