import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { cpus, totalmem } from 'node:os';
import { MongoClient } from 'mongodb';
import { connect, consumer } from '../lookup-benchmark/ack.mjs';
import { random, scenarios, seed, shuffle } from '../lookup-benchmark/corpus.mjs';
import { wire } from '../lookup-benchmark/wire.mjs';
import { auditCorpus, containerStats, controls, cursor, restore } from './evidence.mjs';
import { cell, fixture } from './run-cells.mjs';
import { amend, techniques } from './write.mjs';

const clientOptions = {
  readConcern: { level: 'majority' },
  readPreference: 'primary',
  writeConcern: { w: 'majority', j: true },
  serverSelectionTimeoutMS: 30_000,
  maxPoolSize: 1
};
const contextFor = (client, session) => {
  const db = client.db('amendment_benchmark');
  return { db, session, engine: db.collection('members'), views: db.collection('views') };
};

async function floor(context) {
  const hello = await context.db.admin().command({ hello: 1 });
  assert.equal(hello.isWritablePrimary, true);
  assert.equal(hello.setName, 'lookupbench');
  await context.engine.findOne({ _id: 'causal-floor' }, { session: context.session });
  assert(context.session.operationTime);
  return hello;
}

function commandShape(entry) {
  const { address, commandName, command } = entry;
  assert(command.lsid);
  return {
    address,
    command: commandName,
    collection: command.find ?? command.update,
    ...(command.readConcern && { readConcern: command.readConcern.level, causal: Boolean(command.readConcern.afterClusterTime) }),
    ...(command.updates && { items: command.updates.length, autocommit: command.autocommit, startsTransaction: Boolean(command.startTransaction) }),
    ...(command.writeConcern && { writeConcern: command.writeConcern })
  };
}

async function probe(uri, request, raw) {
  const client = new MongoClient(uri, { ...clientOptions, monitorCommands: true });
  const session = client.startSession({ causalConsistency: true });
  try {
    const context = contextFor(client, session);
    const hello = await floor(context);
    const { original, event } = fixture(request, raw, 0);
    const results = {};
    for (const method of techniques) {
      await restore(context, original, event.sequence - 1);
      const commands = [];
      const record = (entry) => commands.push(commandShape(entry));
      client.on('commandStarted', record);
      await amend(context, method, event);
      client.off('commandStarted', record);
      assert(commands.every(({ address }) => address === hello.me));
      assert.deepEqual(
        commands.map(({ command }) => command),
        ['find', 'find', 'update', 'update', 'commitTransaction']
      );
      assert(commands.slice(0, 2).every(({ readConcern, causal }) => readConcern === 'majority' && causal));
      assert(commands.slice(2, 4).every(({ items, autocommit }) => items === 1 && autocommit === false));
      assert(commands[2].startsTransaction && !commands[3].startsTransaction);
      assert.equal(commands[4].writeConcern.w, 'majority');
      assert.equal(commands[4].writeConcern.j, true);
      results[method] = commands.map(({ address, ...details }) => details);
    }
    assert.deepEqual(results.full, results.field);
    await restore(context, original, 1);
    return results;
  } finally {
    await session.endSession();
    await client.close();
  }
}

async function verifyMarkers(context, corpus) {
  const markers = await context.engine
    .find({ _id: /^progress-/ })
    .sort({ _id: 1 })
    .toArray();
  const expected = corpus.map(({ id }) => cursor({ _id: id }, 1)).sort((a, b) => (a._id < b._id ? -1 : 1));
  assert.deepEqual(markers, expected);
  return markers.length;
}

async function benchmark(run, uri) {
  const { context, independent } = run;
  const pairs = Number(process.env.LOOKUP_PAIRS ?? 100);
  assert(Number.isInteger(pairs) && pairs > 0 && pairs <= 1000);
  await floor(context);
  console.error('Seeding #185 synthetic corpus');
  const corpus = await seed(context.engine, context.views);
  const before = await auditCorpus(independent);
  assert.equal(before.views.rows, 100_000);
  assert.equal(before.members.rows, 100_010);

  const singles = scenarios().filter(({ name }) => name.startsWith('one-'));
  const request = singles[0].request(0);
  const raw = await independent.views.findOne({ _id: request.candidates[0] }, { raw: true });
  const commandProbe = await probe(uri, request, raw);
  const { original, event, position } = fixture(request, raw, 0);
  const negativeControls = await controls(context, independent, original, event, position);

  const seedValue = 0x6a7473;
  const rnd = random(seedValue);
  const cells = [];
  for (const scenario of shuffle(singles, rnd)) cells.push(await cell(run, scenario, pairs, rnd));
  const after = await auditCorpus(independent);
  assert.deepEqual(after, before);
  const restoredCursors = await verifyMarkers(independent, corpus);
  return { corpus, corpusAudit: { before, after, restoredCursors }, seed: seedValue, commandProbe, negativeControls, cells };
}

const port = Number(process.env.LOOKUP_UPSTREAM_PORT);
const tap = await wire(port);
const client = new MongoClient(tap.uri, clientOptions);
const independent = new MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`, clientOptions);
const session = client.startSession({ causalConsistency: true });
let rabbit;
try {
  const context = contextFor(client, session);
  const { version, gitVersion } = await context.db.admin().command({ buildInfo: 1 });
  rabbit = await connect(process.env.LOOKUP_RABBIT_URI);
  const broker = await consumer(rabbit, (method, event) => amend(context, method, event), 'amendment-benchmark');
  const resources = { mongo: containerStats(process.env.LOOKUP_CONTAINER), rabbit: containerStats(process.env.LOOKUP_RABBIT_CONTAINER) };
  const result = await benchmark({ context, independent: contextFor(independent), tap, broker, resources }, tap.uri);
  await broker.close();
  const { version: rabbitVersion } = rabbit.connection.serverProperties;
  const require = createRequire(import.meta.url);
  const metadata = {
    version,
    gitVersion,
    rabbitVersion,
    node: process.version,
    mongoDriver: require('mongodb/package.json').version,
    cpu: cpus()[0].model,
    hostMemoryBytes: totalmem()
  };
  console.log(JSON.stringify({ ...metadata, ...result }));
} finally {
  await session.endSession();
  await client.close();
  await independent.close();
  await tap.close();
  await rabbit?.close();
}
