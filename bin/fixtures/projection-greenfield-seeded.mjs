import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as authoring from '@redemeine/projection';
import { openGreenfieldProjectionService } from '@redemeine/projection-transport/greenfield';
import { bindJoinSeedReader } from '@redemeine/projection-worker-core';
import { connect } from 'amqplib';
import { MongoClient } from 'mongodb';
import { installedRunner } from './projection-installed-runner.mjs';

const format = process.argv[2];
const nearLimit = process.argv[3] === 'near-limit';
const { createProjection, joinInitializer } = format === 'cjs' ? createRequire(import.meta.url)('@redemeine/projection') : authoring;
const aggregate = (aggregateType) => ({ aggregateType, initialState: { lower: { total: 0 } }, pure: { eventProjectors: {} } });
const primary = aggregate('Board');
const order = Object.assign(() => undefined, aggregate('Order'));
const vessel = aggregate('Vessel');
const binding = joinInitializer(order, { from: 'snapshot' });
const definition = createProjection('views', () => ({ value: 0, ...(nearLimit && { ballast: 'x'.repeat(2 ** 24 - 150) }) }))
  .from(primary, {
    attach(draft, event, context) {
      if (!event.payload.noop) draft.value++;
      context.subscribeTo(binding, event.payload.order);
      context.subscribeTo(vessel, 'vessel-1');
    }
  })
  .identity(() => 'A')
  .join(order, {})
  .join(vessel, {
    report(draft) {
      draft.value++;
    }
  })
  .deduplication({ strategy: nearLimit ? 'own_record' : 'in_document' })
  .onJoinInitialize(binding, (draft, seed) => {
    draft.value += seed.lower.total;
  })
  .build();
const database = `packed_seed_${randomUUID().replaceAll('-', '')}`;
const ownerDirectory = await mkdtemp(join(tmpdir(), 'packed-projection-owner-'));
const { REDEMEINE_MONGO_URI: mongoUri, REDEMEINE_RABBIT_URI: rabbitUrl } = process.env;
let reads = 0;
const provider = format && mongoUri ? new MongoClient(mongoUri) : undefined;
const seed = bindJoinSeedReader(binding, {
  policy: 'bestEffort',
  seedGeneration: 'snapshot-1',
  async readOne(aggregateId) {
    reads++;
    return {
      state: provider
        ? (
            await provider
              .db(database)
              .collection('producer')
              .findOne({ _id: aggregateId }, { readConcern: { level: 'majority' } })
          ).state
        : { lower: { total: 41 } },
      provenance: {
        aggregateType: 'Order',
        aggregateId,
        documentId: aggregateId,
        from: 'snapshot',
        seedName: 'Order',
        seedGeneration: 'snapshot-1',
        position: { kind: 'unknown' }
      }
    };
  }
});
const options = {
  ownerDirectory,
  database,
  mongoUri: mongoUri ?? 'mongodb://127.0.0.1:1/?replicaSet=greenfield',
  rabbitUrl: rabbitUrl ?? 'amqp://127.0.0.1:1',
  queue: database,
  partitionId: 'boards',
  maxMessageBytes: 16_384,
  deadLetterExchange: `${database}.dlx`,
  deadLetterRoutingKey: `${database}.dead`,
  definitions: [{ generation: 'v1', viewCollection: 'views', ...(!nearLimit && { projectionChanges: 'changes' }), definition, joinSeedReaders: [seed] }]
};

async function deliver(admin, settled, event) {
  let timer;
  try {
    const id = randomUUID();
    admin.sendToQueue(
      options.queue,
      Buffer.from(
        JSON.stringify({
          id,
          partitionId: 'boards',
          streamId: randomUUID(),
          commitSequence: 0,
          events: [
            {
              id: randomUUID(),
              version: 1,
              ...event,
              timestamp: '2026-12-02T00:00:00Z'
            }
          ]
        })
      ),
      { messageId: id, persistent: true }
    );
    await admin.waitForConfirms();
    const outcome = await Promise.race([
      settled,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Packed hosted delivery did not settle.')), 5000);
      })
    ]);
    assert.equal(outcome.kind, 'ack');
  } finally {
    clearTimeout(timer);
  }
}

async function dispatch() {
  let settle;
  const updates = [];
  const service = await openGreenfieldProjectionService({
    ...options,
    observeSettlement: (outcome) => settle(outcome),
    observeMongo: {
      started({ command }) {
        if (command.update === 'views') updates.push(...command.updates);
      }
    }
  });
  const mongo = new MongoClient(mongoUri);
  const rabbit = await connect(rabbitUrl);
  const admin = await rabbit.createConfirmChannel();
  const db = mongo.db(database);
  const send = (event) =>
    deliver(
      admin,
      new Promise((resolve) => {
        settle = resolve;
      }),
      event
    );
  try {
    await service.start();
    await send({ aggregateType: 'Board', aggregateId: 'A', type: 'attach', payload: { order: 'order-1' } });
    assert.equal(reads, 1);
    assert.deepEqual((await db.collection('views').findOne({ _id: 'A' }))?.state, { value: 42 });
    assert.equal((await db.collection('engine').findOne({ kind: 'members', 'seeds.0': { $exists: true } }))?.seeds[0].provenance.seedName, 'Order');
    assert.equal((await db.collection('changes').findOne())?.targets[0].transitions[0].joinSeeds[0].seedName, 'Order');
    await send({ aggregateType: 'Vessel', aggregateId: 'vessel-1', type: 'report', payload: {} });
    assert.deepEqual((await db.collection('views').findOne({ _id: 'A' }))?.state, { value: 43 });
    assert.equal(reads, 1);
    await send({ aggregateType: 'Board', aggregateId: 'A', type: 'attach', payload: { order: 'order-2' } });
    assert.equal(reads, 2);
    assert.deepEqual(
      updates.map(({ q, u }) => [q._id, q.revision, u.$set['state.value'], Object.hasOwn(u.$set, 'state')]),
      [
        ['A', 1, 43, false],
        ['A', 2, 85, false]
      ]
    );
    const history = await db.collection('changes').findOne({ 'targets.revision': 3 });
    const transition = history.targets[0].transitions[0];
    assert.equal(transition.joinSeeds[0].aggregateId, 'order-2');
    assert.deepEqual(transition.patch, [{ op: 'replace', path: '/value', value: 85 }]);
    assert.deepEqual((await db.collection('views').findOne({ _id: 'A' })).state, { value: 85 });
  } finally {
    await service.shutdown();
    await admin.deleteQueue(options.queue);
    await admin.deleteExchange(options.deadLetterExchange);
    await db.dropDatabase();
    await Promise.all([mongo.close(), rabbit.close()]);
  }
}

try {
  if (format && mongoUri && rabbitUrl) {
    await installedRunner(options, provider.db(database), format === 'peer', nearLimit);
    assert.equal(reads, format === 'peer' ? 0 : 1);
  } else if (mongoUri && rabbitUrl) await dispatch();
  else {
    const forged = { ...options.definitions[0], joinSeedReaders: [{ ...seed }] };
    await assert.rejects(openGreenfieldProjectionService({ ...options, definitions: [forged] }), /authentic reader/);
    await assert.rejects(openGreenfieldProjectionService({ ...options, ownerDirectory: join(ownerDirectory, 'absent') }), { code: 'ENOENT' });
    assert.equal(reads, 0);
  }
} finally {
  await provider?.close();
  await rm(ownerDirectory, { recursive: true, force: true });
}
