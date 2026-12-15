import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { projectionGreenfieldMemberKey, projectionUuidToBase64Url22 } from '/app/node_modules/@redemeine/projection-runtime-core/dist/index.js';

const require = createRequire('/app/package.json');
const { MongoClient } = require('mongodb');
const { connect } = require('amqplib');
const env = process.env;
const orderSource = '00000000-0000-4000-8000-000000000001';
const sailingSource = '00000000-0000-4000-8000-000000000002';
const order = { aggregateType: 'Order', aggregateId: 'Order42' };
const majority = { readConcern: { level: 'majority' } };

function message(sequence, sailing, sailingIds) {
  const id = randomUUID();
  return {
    id,
    body: Buffer.from(
      JSON.stringify({
        id,
        partitionId: env.REDEMEINE_PARTITION_ID,
        streamId: sailing ? sailingSource : orderSource,
        commitSequence: sequence,
        events: [
          {
            ...(sailing ? { aggregateType: 'Sailing', aggregateId: sailing } : order),
            id: randomUUID(),
            version: sequence,
            type: sailing ? 'scheduled' : 'amended',
            payload: sailing ? {} : { sailingIds },
            timestamp: '2026-12-02T00:00:00Z'
          }
        ]
      })
    )
  };
}

async function withBroker(fn) {
  const conn = await connect(env.REDEMEINE_RABBIT_URI);
  try {
    return await fn(await conn.createConfirmChannel());
  } finally {
    await conn.close();
  }
}

async function publish(messages) {
  await withBroker(async (channel) => {
    for (const { id, body } of messages) {
      channel.sendToQueue(env.REDEMEINE_RABBIT_QUEUE, body, { messageId: id, persistent: true });
    }
    await channel.waitForConfirms();
  });
}

async function manifests(db, stage) {
  const [targets, markers] = {
    first: [
      ['A', 'B'],
      [0, 0, undefined]
    ],
    drained: [
      ['A', 'C'],
      [1, 1, 1]
    ],
    restarted: [['B'], [2, 2, 2]]
  }[stage];
  const sequence = markers[0];
  const marker = projectionUuidToBase64Url22(orderSource);
  const scope = { projectionName: 'sailingManifest', projectionGeneration: 'v1' };
  const member = projectionGreenfieldMemberKey(scope, order);
  assert.deepEqual((await db.collection('engine').findOne({ _id: member }, majority))?.targetDocumentIds, targets);
  for (const [i, id] of ['A', 'B', 'C'].entries()) {
    const row = await db.collection('sailing_manifests').findOne({ _id: id }, majority);
    assert.deepEqual(row?.state, { id, orderIds: targets.includes(id) ? [order.aggregateId] : [] });
    assert.equal(row?.sourceProgress?.[marker], markers[i]);
  }
  const summary = await db.collection('order_summaries').findOne({ _id: order.aggregateId }, majority);
  assert.equal(summary?.state.amendments, sequence + 1);
  assert.equal(summary?.sourceProgress?.[marker], sequence);
}

async function withMongo(fn) {
  const mongo = new MongoClient(env.REDEMEINE_MONGO_URI, { serverSelectionTimeoutMS: 2000, timeoutMS: 16000 });
  try {
    return await fn(mongo.db(env.REDEMEINE_MONGO_DATABASE), mongo.db('admin'));
  } finally {
    await mongo.close();
  }
}

async function observe(stage) {
  await withMongo(async (db) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await manifests(db, stage);
      } catch (error) {
        if (attempt === 99) throw error;
        await delay(50);
      }
    }
  });
}

const [action, input] = process.argv.slice(2);
switch (action) {
  case 'setup':
    await withBroker(async (channel) => {
      await channel.assertExchange(env.REDEMEINE_DEAD_LETTER_EXCHANGE, 'direct', { durable: true });
      await channel.assertQueue(env.REDEMEINE_RABBIT_QUEUE, {
        durable: true,
        arguments: { 'x-queue-type': 'classic' },
        deadLetterExchange: env.REDEMEINE_DEAD_LETTER_EXCHANGE,
        deadLetterRoutingKey: env.REDEMEINE_DEAD_LETTER_ROUTING_KEY
      });
    });
    break;
  case 'first':
    await publish([...['A', 'B', 'C'].map((id, i) => message(i, id)), message(0, undefined, ['A', 'B'])]);
    break;
  case 'amend':
    await publish([message(Number(input), undefined, { 1: ['C', 'A', 'A'], 2: ['B'], 3: ['A'] }[input])]);
    break;
  case 'observe':
    await observe(input);
    break;
  case 'failpoint':
    await withMongo(async (_db, admin) => {
      const { count } = await admin.command({
        configureFailPoint: 'failCommand',
        mode: { times: 1 },
        data: { appName: 'image-runner', failCommands: ['find'], blockConnection: true, blockTimeMS: 9000 }
      });
      console.log(count);
    });
    break;
  case 'admitted':
    await withMongo((_db, admin) => admin.command({ waitForFailPoint: 'failCommand', timesEntered: Number(input) + 1, maxTimeMS: 8000 }));
    break;
  case 'versions':
    await withMongo(async (_db, admin) => {
      console.log(JSON.stringify({ node: process.version, mongo: (await admin.command({ buildInfo: 1 })).version }));
    });
    break;
  default:
    throw new Error('Unknown image smoke client command.');
}
