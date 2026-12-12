import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BSON, MongoClient, type CommandStartedEvent, type CommandSucceededEvent, type Db } from 'mongodb';
import type { ProjectionSourceCommitStorePort } from '@redemeine/projection-runtime-core';
import type { MongoJoinedSourceCommitStoreOptions } from '@redemeine/projection-runtime-store-mongodb';
import { fixtureOptions, fixtureRecording, joinedFixtureScope, turn } from './joinMembershipFixture';
import { summarizeLatency } from './sourceProgressBenchmarkSupport';

type Runtime = {
  core: typeof import('@redemeine/projection-runtime-core');
  worker: typeof import('@redemeine/projection-worker-core');
  mongo: typeof import('@redemeine/projection-runtime-store-mongodb');
};
type State = { unrelated: string; leaf: number; items: number[] };
type Scenario = { bytes: number; recording: boolean; change: 'leaf' | 'array' };

async function loadRuntime(root: string): Promise<Runtime> {
  const load = (name: string) => import(pathToFileURL(resolve(root, `packages/${name}/dist/index.js`)).href);
  const [core, worker, mongo] = await Promise.all([
    load('projection-runtime-core'), load('projection-worker-core'), load('projection-runtime-store-mongodb')
  ]);
  return { core, worker, mongo };
}

function openStore(runtime: Runtime, client: MongoClient, db: Db) {
  const options: MongoJoinedSourceCommitStoreOptions<State> = {
    scope: joinedFixtureScope,
    collection: db.collection('views'), joinMembershipCollection: db.collection('members'),
    linkCollection: db.collection('scalar'), dedupeCollection: db.collection('progress'),
    changeCollection: db.collection('changes'), mongoClient: client
  };
  if (typeof runtime.mongo.createMongoJoinedSourceCommitStore === 'function') {
    return runtime.mongo.createMongoJoinedSourceCommitStore(options);
  }
  // The old joined constructor is used only when measuring the exact base build.
  const BaseStore = runtime.mongo.MongoProjectionStore as unknown as new (options: MongoJoinedSourceCommitStoreOptions<State>) =>
    ProjectionSourceCommitStorePort<State> & { initializeProjectionSourceCommitStore(): Promise<void> };
  const store = new BaseStore(options);
  return { store, initialize: () => store.initializeProjectionSourceCommitStore() };
}

function openCoordinator(runtime: Runtime, store: ProjectionSourceCommitStorePort<State>, scenario: Scenario) {
  const board = { aggregateType: 'Board', pure: { eventProjectors: { open() {} } } };
  const order = { aggregateType: 'Order', pure: { eventProjectors: { step() {} } } };
  const definition = runtime.core.createProjection('boards', (): State => ({ unrelated: 's'.repeat(scenario.bytes), leaf: 0, items: [] }))
    .from(board, { open(draft) { draft.leaf = 1; } })
    .join(order, { step(draft) {
      if (scenario.change === 'leaf') draft.leaf = 3 - draft.leaf;
      else if (draft.items.length) draft.items.pop();
      else draft.items.push(11);
    } }).joinRight(order, { step: () => 'A' }).deduplication({ strategy: 'own_record' }).build();
  const fixture = fixtureRecording(fixtureOptions(store as unknown as Parameters<typeof fixtureOptions>[0]), scenario.recording);
  const options = { ...fixture, store, definitions: [{ ...fixture.definitions[0]!, definition }] };
  return runtime.worker.createProjectionCommitCoordinator(options);
}

function normalizeCommand({ databaseName, commandName, command }: CommandStartedEvent, db: string, reply: unknown) {
  assert(reply && typeof reply === 'object');
  const operation = command.updates?.[0] as { q: BSON.Document; u: Record<string, BSON.Document> } | undefined;
  const readFilter = command.filter as BSON.Document | undefined;
  return {
    command: commandName, database: databaseName === db ? 'fixture' : databaseName, collection: command[commandName],
    inTransaction: command.autocommit === false, startsTransaction: command.startTransaction === true,
    requestBytes: BSON.calculateObjectSize(command), replyBytes: BSON.calculateObjectSize(reply),
    writeItems: (command.updates?.length ?? 0) + (command.documents?.length ?? 0),
    ...(readFilter ? { filter: readFilter } : {}),
    ...(operation ? { filter: operation.q, modifiers: Object.fromEntries(
      Object.entries(operation.u).map(([operator, value]) => [operator, Object.keys(value)])
    ) } : {})
  };
}

async function sampleTurn(client: MongoClient, db: Db, work: () => Promise<unknown>) {
  const starts: CommandStartedEvent[] = [];
  const replies = new Map<number, unknown>();
  const start = (event: CommandStartedEvent) => starts.push(event);
  const end = ({ requestId, reply }: CommandSucceededEvent) => replies.set(requestId, reply);
  client.on('commandStarted', start).on('commandSucceeded', end);
  const t = performance.now();
  try {
    await work();
    const ms = performance.now() - t;
    assert.equal(starts.length, replies.size);
    return { ms, commands: starts.map((event) => normalizeCommand(event, db.databaseName, replies.get(event.requestId))) };
  } finally {
    client.off('commandStarted', start).off('commandSucceeded', end);
  }
}

function assertBoundedWrites(sample: Awaited<ReturnType<typeof sampleTurn>>, scenario: Scenario) {
  const actual = sample.commands.map(({ command, collection }) => `${command}:${collection}`);
  assert.deepEqual(actual, ['find:members', 'find:progress', 'find:views', 'commitTransaction:1',
    'update:views', 'update:members', 'update:progress', ...(scenario.recording ? ['update:changes'] : []), 'commitTransaction:1']);
  const update = sample.commands.find(({ command, collection }) => command === 'update' && collection === 'views');
  assert(update && update.writeItems === 1 && update.requestBytes < 2_048);
  assert(update.filter?.v2WriteId && update.filter.v2Revision > 0);
  const paths = Object.values(update.modifiers ?? {}).flat();
  assert(paths.includes(scenario.change === 'leaf' ? 'state.leaf' : 'state.items'), JSON.stringify(update));
  assert(!paths.includes('state') && !paths.includes('state.unrelated'));
}

async function measure(client: MongoClient, runtime: Runtime, scenario: Scenario, count: number) {
  const db = client.db(`joined_field_${randomUUID().replaceAll('-', '')}`);
  const { store, initialize } = openStore(runtime, client, db);
  const coordinator = openCoordinator(runtime, store, scenario);
  const source = randomUUID();
  const step = (sequence: number) => turn(source, sequence, 'Order42', [['step']]);
  const apply = async (input: ReturnType<typeof turn>) => {
    const outcome = await coordinator.process(input);
    assert.equal(outcome.status, 'completed', JSON.stringify(outcome));
  };
  try {
    await initialize();
    await apply(turn(randomUUID(), 0, 'A', [['open']], 'Board'));
    for (let i = 0; i < 10; i++) await apply(step(i));
    const samples = [];
    for (let i = 0; i < count; i++) {
      const sample = await sampleTurn(client, db, () => apply(step(10 + i)));
      assertBoundedWrites(sample, scenario);
      samples.push(sample);
    }
    const view = await db.collection<{ _id: string; state: State; v2Revision: number }>('views').findOne({ _id: 'A' });
    assert.equal(view?.state.unrelated.length, scenario.bytes);
    assert.equal(view?.v2Revision, 11 + count);
    assert.equal(await db.collection('changes').countDocuments({ sourceId: source }), scenario.recording ? 10 + count : 0);
    return { ...scenario, latency: summarizeLatency(samples.map(({ ms }) => ms)), samples };
  } finally {
    assert(await db.dropDatabase());
  }
}

async function main() {
  const { REDEMEINE_FIELD_MONGO_URI: uri, REDEMEINE_FIELD_RUNTIME_ROOT: root, REDEMEINE_FIELD_SHA: gitSha } = process.env;
  assert(uri && root && gitSha);
  const count = Number(process.argv[2] ?? 100);
  assert(Number.isSafeInteger(count) && count > 0);
  const runtime = await loadRuntime(root);
  const client = new MongoClient(uri, { monitorCommands: true });
  try {
    const { version: mongo } = await client.db('admin').command({ buildInfo: 1 });
    const scenarios = [];
    for (const change of ['leaf', 'array'] as const) {
      for (const bytes of [64 * 1024, 1024 * 1024]) {
        for (const recording of [false, true]) scenarios.push(await measure(client, runtime, { change, bytes, recording }, count));
      }
    }
    console.log(JSON.stringify({ gitSha, mongo, node: process.version, scenarios }));
  } finally {
    await client.close();
  }
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
