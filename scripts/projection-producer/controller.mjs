import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { projectionGreenfieldMemberKey, projectionUuidToBase64Url22 } from '/app/node_modules/@redemeine/projection-runtime-core/dist/index.js';
import { sha256 } from '../projection-runner-image/build-input.mjs';
import { serveMongoWire } from './mongo-wire.mjs';
import { checkpoint, exchange, queue } from './pins.mjs';
import { serveWire } from './wire.mjs';

const require = createRequire('/app/package.json');
const {
  MongoClient,
  Db,
  BSON: { EJSON, deserialize }
} = require('mongodb');
const { connect } = require('amqplib');
const { default: EventStore, Event } = require('tapeworm');
const { default: MongoPersistence } = require('tapeworm_persistence_store_mongodb');
const majority = { readConcern: { level: 'majority' } };
const order = { aggregateType: 'Order', aggregateId: 'Order42' };
const watch = 'qualification.capture';
const orderStream = '00000000-0000-4000-8000-000000000001';
const laneStream = '00000000-0000-4000-8000-000000000003';
const sailingStreams = {
  A: '00000000-0000-4000-8000-000000000004',
  B: '00000000-0000-4000-8000-000000000005',
  C: '00000000-0000-4000-8000-000000000002'
};
const env = process.env;

async function mongo(uri, fn) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 2000, timeoutMS: 10000 });
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

async function rabbit(lane, fn) {
  const conn = await connect(lane === 'positive' ? env.ADMIN_POSITIVE : env.ADMIN_NEGATIVE, { timeout: 3000 });
  try {
    return await fn(await conn.createChannel());
  } finally {
    await conn.close();
  }
}

async function topology(lane) {
  await rabbit(lane, async (channel) => {
    await channel.assertExchange(exchange, 'headers', { durable: true });
    await channel.assertExchange('dead', 'direct', { durable: true });
    await channel.assertQueue('quarantine', { durable: true });
    await channel.bindQueue('quarantine', 'dead', 'failed');
    await channel.assertQueue(queue, { durable: true, arguments: { 'x-queue-type': 'classic' }, deadLetterExchange: 'dead', deadLetterRoutingKey: 'failed' });
    await channel.assertQueue(watch, { durable: true });
    const routing = { 'x-match': 'all', collection: 'commits', partitionId: 'master', tenant: 'positive' };
    if (lane === 'positive') {
      for (const name of [queue, watch]) await channel.bindQueue(name, exchange, '', routing);
    } else {
      await channel.bindQueue(queue, exchange, '', { ...routing, partitionId: 'foreign', tenant: 'negative' });
    }
    await channel.assertQueue('other_collection', { durable: true });
    await channel.bindQueue('other_collection', exchange, '', { ...routing, collection: 'foreign', tenant: lane });
  });
}

async function setup() {
  for (const lane of ['positive', 'negative']) await topology(lane);
  await assert.rejects(connect(env.WORKER_NEGATIVE, { timeout: 3000 }));
  const denial = (await wire('')).events.find((event) => event.method === 'connection-close' && event.direction === 'down');
  assert([403, 530].includes(denial?.replyCode), 'Expected broker vhost authorization denial');
  return mongo(env.ADMIN_MONGO, async (client) => {
    for (const [lane, user, pwd] of [
      ['positive', 'srcpos', env.POSITIVE_PASSWORD],
      ['negative', 'srcneg', env.NEGATIVE_PASSWORD],
      ['views', 'target', env.TARGET_PASSWORD]
    ]) {
      const db = client.db(lane);
      await db.command({ createUser: user, pwd, roles: [{ role: 'readWrite', db: lane }] });
      if (lane !== 'views') await db.createCollection('commits');
    }
    const admin = client.db('admin');
    const version = (await admin.command({ buildInfo: 1 })).version;
    await mongo(env.RUNNER_MONGO.replace('appName=qualified-runner', 'appName=acl-probe'), async (worker) => {
      await assert.rejects(worker.db('positive').collection('commits').findOne({}), { code: 13 });
      await assert.rejects(worker.db('negative').collection('commits').findOne({}), { code: 13 });
    });
    return { version, sourceAclDenied: true, foreignVhostDenied: denial.replyCode };
  });
}

// Only the physical collection name is remapped. Tapeworm still creates its
// indexes, computes commit/event positions and writes the actual commit row.
class CommitDb extends Db {
  collection(name, options) {
    return super.collection(name === 'tw_master_commits' ? 'commits' : name, options);
  }
}

function fixture(step) {
  if (step === 'direct' || Object.hasOwn(sailingStreams, step)) {
    const id = step === 'direct' ? 'C' : step;
    return [sailingStreams[id], { aggregateType: 'Sailing', aggregateId: id }, ['scheduled'], {}];
  }
  if (step === 'negative') return [laneStream, order, ['amended'], { sailingIds: ['B'] }];
  if (step === 'initial') return [orderStream, order, ['amended', 'amended'], { sailingIds: ['A', 'B'] }];
  assert.equal(step, 'warm');
  return [orderStream, order, ['amended'], { sailingIds: ['C', 'A', 'A'] }];
}

async function append(step) {
  const lane = step === 'negative' ? 'negative' : 'positive';
  return mongo(env.ADMIN_MONGO.replace('appName=observer', 'appName=fixture'), async (client) => {
    const db = new CommitDb(client, lane, { ...majority, writeConcern: { w: 'majority' } });
    const [streamId, aggregate, types, payload] = fixture(step);
    const partition = await new EventStore(new MongoPersistence(db)).openPartition('master');
    const stream = await partition.openStream(streamId, true);
    const input = types.map((type) => ({
      ...new Event(randomUUID(), type, payload),
      ...aggregate,
      timestamp: '2026-12-02T00:00:00.000Z'
    }));
    for (const event of input) stream.append(event);
    const id = randomUUID();
    await stream.commit(id);
    const row = await db.collection('commits').findOne({ id }, majority);
    assert(row);
    assert.equal(row.streamId, streamId);
    assert.equal(row.partitionId, 'master');
    assert.equal(row.commitSequence, step === 'warm' || step === 'direct' ? 1 : 0);
    assert.deepEqual(
      row.events.map(({ id, type, payload, aggregateType, aggregateId }) => ({ id, type, payload, aggregateType, aggregateId })),
      input.map(({ id, type, payload, aggregateType, aggregateId }) => ({ id, type, payload, aggregateType, aggregateId }))
    );
    const versions = step === 'initial' ? [0, 1] : step === 'warm' ? [2] : step === 'direct' ? [1] : [0];
    assert.deepEqual(
      row.events.map(({ version }) => version),
      versions
    );
    return { id, streamId, sequence: row.commitSequence, token: row.token.toUUID().toString(), events: row.events.map(({ id }) => id), commit: row };
  });
}

async function capture(expected) {
  return rabbit('positive', async (channel) => {
    // This is the observer copy, not the runner delivery under test.
    const message = await channel.get(watch, { noAck: true });
    if (!message) return null;
    assert.equal(message.properties.messageId, expected);
    const body = JSON.parse(message.content);
    return { body, sha256: sha256(message.content) };
  });
}

async function positions() {
  return mongo(env.ADMIN_MONGO, async (client) => {
    const result = {};
    for (const lane of ['positive', 'negative']) {
      const row = await client.db(lane).collection('tw_dispatcher_state').findOne({ _id: checkpoint }, majority);
      result[lane] = row && { hash: sha256(EJSON.stringify(row, { relaxed: false })), token: row.lastCommitToken ? String(row.lastCommitToken) : null };
    }
    return result;
  });
}

async function projection(stage) {
  return mongo(env.ADMIN_MONGO, async (client) => {
    const db = client.db('views');
    const marker = projectionUuidToBase64Url22(orderStream);
    const member = projectionGreenfieldMemberKey({ projectionName: 'sailingManifest', projectionGeneration: 'v1' }, order);
    const ids = stage === 'initial' ? ['A', 'B'] : ['A', 'C'];
    const evidence = {};
    for (const id of stage === 'direct' ? ['C'] : ['A', 'B', 'C']) {
      const row = await db.collection('sailing_manifests').findOne({ _id: id }, majority);
      const applied = stage === 'direct' ? undefined : stage === 'warm' ? 1 : id !== 'C' ? 0 : undefined;
      assert.deepEqual(row?.state, { id, orderIds: stage !== 'direct' && ids.includes(id) ? ['Order42'] : [] });
      assert.equal(row?.sourceProgress?.[marker], applied);
      assert.equal(row?.sourceProgress?.[projectionUuidToBase64Url22(sailingStreams[id])], id === 'C' ? 1 : 0);
      evidence[id] = row;
    }
    if (stage === 'direct') return evidence;
    const membership = await db.collection('engine').findOne({ _id: member }, majority);
    assert.deepEqual(membership?.targetDocumentIds, ids);
    const summary = await db.collection('order_summaries').findOne({ _id: order.aggregateId }, majority);
    assert.deepEqual(summary?.state, { amendments: stage === 'initial' ? 2 : 3 });
    assert.equal(summary?.sourceProgress?.[marker], stage === 'initial' ? 0 : 1);
    return { ...evidence, summary, membership };
  });
}

async function commands() {
  const { mongo } = await wire('');
  assert.equal(mongo.failed, false, 'Mongo wire observer failed');
  const trace = mongo.commands.filter(({ app }) => app === 'qualified-runner');
  assert(
    trace.every(({ database }) => database === 'views' || database === 'admin'),
    'Unexpected worker database on wire'
  );
  return trace.map(({ command, database, collection }) => (collection ? `${database}.${collection}.${command}` : command));
}

async function observerProbe() {
  const uri = env.ADMIN_MONGO.replace('appName=observer', 'appName=observer-control');
  await mongo(uri, async (client) => {
    const db = client.db('views');
    const training = await db.createCollection('observer_control');
    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        await training.updateOne({ _id: 'control' }, { $set: { value: 1 } }, { upsert: true, session });
      });
    } finally {
      await session.endSession();
    }
  });
  const result = await wire('');
  assert.equal(result.mongo.failed, false);
  const trace = result.mongo.commands.filter(({ app }) => app === 'observer-control').map(({ command }) => command);
  assert.deepEqual(trace, ['create', 'update', 'commitTransaction']);
  return trace;
}

async function queues(lane) {
  return rabbit(lane, async (channel) => {
    const rows = {};
    for (const name of [queue, watch, 'other_collection', 'quarantine']) {
      const { messageCount, consumerCount } = await channel.checkQueue(name);
      rows[name] = { messageCount, consumerCount };
    }
    return rows;
  });
}

const wire = (path, method = 'GET') => fetch(`http://127.0.0.1:8081/${path}`, { method, signal: AbortSignal.timeout(2000) }).then((res) => res.json());
const handlers = { setup, append, capture, positions, projection, commands, observerProbe, queues, wire: () => wire(''), arm: () => wire('arm', 'POST') };
const [action, input] = process.argv.slice(2);
try {
  if (action === 'serve') serveWire(require(join(dirname(require.resolve('amqplib')), 'lib/frame.js')), serveMongoWire(deserialize));
  else console.log(JSON.stringify(await handlers[action](input)));
} catch (error) {
  const frame = /(?:controller|wire)\.mjs:\d+:\d+/u.exec(error?.stack ?? '')?.[0] ?? 'unknown';
  const code = Number.isSafeInteger(error?.code) ? error.code : 'unknown';
  console.error(`Qualification controller failed (${Object.hasOwn(handlers, action) ? action : 'startup'}).`);
  console.error(`QUAL_DIAG ${frame} ${code}`);
  process.exitCode = 1;
}
