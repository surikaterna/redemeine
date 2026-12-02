import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpus, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { MongoClient } from 'mongodb';
import { random, scenarios, seed, shuffle } from './corpus.mjs';
import { digest, explain, methods } from './reads.mjs';
import { wire } from './wire.mjs';

const name = process.env.LOOKUP_CONTAINER;
const clientOptions = {
  readConcern: { level: 'majority' },
  readPreference: 'primary',
  writeConcern: { w: 'majority', j: true },
  serverSelectionTimeoutMS: 30_000,
  maxPoolSize: 1
};
const commands = new Set(['find', 'aggregate', 'getMore']);

async function establishFloor(db, session) {
  const hello = await db.admin().command({ hello: 1 });
  assert.equal(hello.isWritablePrimary, true);
  assert.equal(hello.setName, 'lookupbench');
  await db.collection('members').findOne({ _id: 'causal-floor' }, { session });
  assert(session.operationTime, 'Causal floor was not established');
  return hello;
}

async function verifyReadCommands(uri, request) {
  const client = new MongoClient(uri, { ...clientOptions, monitorCommands: true });
  const session = client.startSession({ causalConsistency: true });
  try {
    const db = client.db('lookup_benchmark');
    const hello = await establishFloor(db, session);
    const captured = [];
    client.on('commandStarted', ({ commandName, command, address }) => {
      if (!commands.has(commandName)) return;
      assert.equal(address, hello.me);
      assert(!command.$readPreference || command.$readPreference.mode === 'primary');
      if (commandName !== 'getMore') {
        assert.equal(command.readConcern.level, 'majority');
        assert(command.readConcern.afterClusterTime);
      }
      assert(command.lsid);
      captured.push(commandName);
    });
    const context = { db, session, engine: db.collection('members'), views: db.collection('views') };
    for (const method of Object.keys(methods)) {
      await methods[method](context, request);
      assertCommands('move-3x8MiB', method, captured.splice(0));
    }
  } finally {
    await session.endSession();
    await client.close();
  }
}

async function resources(db) {
  const wt = (await db.admin().command({ serverStatus: 1 })).wiredTiger.cache;
  const docker = execFileSync('docker', ['exec', name, 'sh', '-c', 'cat /sys/fs/cgroup/cpu.stat; grep "^VmRSS:" /proc/1/status'], { encoding: 'utf8' });
  const read = (regex) => Number(docker.match(regex)?.[1]);
  return {
    mongoContainerCpuUsec: read(/^usage_usec (\d+)/m),
    mongoThrottledUsec: read(/^throttled_usec (\d+)/m),
    mongodRssKiB: read(/^VmRSS:\s+(\d+)/m),
    wtCacheMaxBytes: wt['maximum bytes configured'],
    wtCacheBytes: wt['bytes currently in the cache'],
    wtPagesRead: wt['pages read into cache'],
    wtBytesRead: wt['bytes read into cache'],
    clientRssBytes: process.memoryUsage.rss(),
    clientPeakRssKiB: process.resourceUsage().maxRSS
  };
}

async function sample(context, tap, request, method) {
  tap.start();
  const begin = performance.now();
  const cpu = process.cpuUsage();
  const result = await methods[method](context, request);
  const ms = performance.now() - begin;
  const { user, system } = process.cpuUsage(cpu);
  const wire = tap.stop();
  return { ms, clientCpuUsec: user + system, wire, ...digest(request, result) };
}

function assertCommands(scenario, method, actual) {
  const expected = method === 'lookup' ? ['aggregate'] : ['find'];
  if (method === 'twoFind' && scenario !== 'empty') expected.push('find');
  assert.deepEqual(actual.slice(0, expected.length), expected);
  const continuation = actual.slice(expected.length);
  if (scenario === 'move-3x8MiB') assert(continuation.length && continuation.every((name) => name === 'getMore'));
  else assert.equal(continuation.length, 0);
}

async function pair(context, tap, scenario, id, order) {
  const samples = {};
  const request = scenario.request(id);
  for (const method of order) {
    const result = await sample(context, tap, request, method);
    assertCommands(scenario.name, method, result.wire.map(({ command }) => command));
    samples[method] = result;
  }
  assert.equal(samples.twoFind.sha256, samples.lookup.sha256);
  assert.equal(samples.twoFind.fullViewBsonBytes, samples.lookup.fullViewBsonBytes);
  if (scenario.name === 'move-3x8MiB') assert(samples.lookup.fullViewBsonBytes > 16 * 1024 ** 2);
  return { id, order, ...samples };
}

function schedule(scenario, count, rnd) {
  const ids = [];
  while (ids.length < count) ids.push(...shuffle([...scenario.ids], rnd));
  const orders = shuffle(Array.from({ length: count }, (_, i) => (i % 2 ? ['lookup', 'twoFind'] : ['twoFind', 'lookup'])), rnd);
  return ids.slice(0, count).map((id, i) => ({ id, order: orders[i] }));
}

async function benchmark(context, tap, scenario, count, warmups, rnd) {
  console.error(`${scenario.name}: ${warmups} warmup + ${count} measured pairs`);
  const run = ({ id, order }) => pair(context, tap, scenario, id, order);
  for (const step of schedule(scenario, warmups, rnd)) await run(step);
  global.gc();
  const before = await resources(context.db);
  const pairs = [];
  for (const step of schedule(scenario, count, rnd)) pairs.push(await run(step));
  const after = await resources(context.db);
  return { name: scenario.name, before, after, pairs };
}

async function run(db, session, tap) {
  const engine = db.collection('members');
  const views = db.collection('views');
  const context = { db, session, engine, views };
  await establishFloor(db, session);
  console.error('Seeding 100,000 views and memberships');
  const corpus = await seed(engine, views);
  assert.equal(await views.countDocuments({}, { hint: '_id_' }), 100_000);
  const collections = {};
  for (const collection of [engine, views]) {
    const { count, size, storageSize, totalIndexSize } = await db.command({ collStats: collection.collectionName });
    collections[collection.collectionName] = { count, size, storageSize, totalIndexSize, indexes: await collection.indexes() };
  }
  console.error(JSON.stringify({ collections, corpus }));
  const cells = scenarios();
  const phase = process.env.LOOKUP_PHASE ?? 'read';
  assert(['read', 'ack'].includes(phase));
  const samples = Number(process.env.LOOKUP_PAIRS ?? (phase === 'read' ? 100 : 20));
  assert(Number.isInteger(samples) && samples > 0 && samples <= 1000);
  const rnd = random(0xb16250);
  if (phase === 'ack') {
    const { ackBenchmark } = await import('./ack.mjs');
    const ackRuns = await ackBenchmark(context, tap, clientOptions, (scenario) => schedule(scenario, samples + 4, rnd));
    return { collections, corpus, ackRuns };
  }
  const runs = [];
  for (const cell of cells) runs.push(await benchmark(context, tap, cell, samples, Math.max(cell.ids.length, 10), rnd));
  await verifyReadCommands(tap.uri, cells.find(({ name }) => name === 'move-3x8MiB').request(1));
  const plans = {};
  for (const cell of cells) plans[cell.name] = await explain(context, cell.request(cell.ids[0]));
  return { collections, corpus, runs, plans };
}

const tap = await wire(Number(process.env.LOOKUP_UPSTREAM_PORT));
const client = new MongoClient(tap.uri, clientOptions);
const session = client.startSession({ causalConsistency: true });
try {
  const db = client.db('lookup_benchmark');
  const { version, gitVersion } = await db.admin().command({ buildInfo: 1 });
  const results = await run(db, session, tap);
  console.log(JSON.stringify({ version, gitVersion, node: process.version, cpu: cpus()[0].model, hostMemoryBytes: totalmem(), ...results }));
} finally {
  await session.endSession();
  await client.close();
  await tap.close();
}
