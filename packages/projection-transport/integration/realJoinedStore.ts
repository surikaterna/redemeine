import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { MongoClient, type CommandStartedEvent } from 'mongodb';
import { MongoGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-mongodb';
import { createGreenfieldProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import { generation, viewFixture } from './joinSeedFixture';
import type { Row } from './greenfield/fixture';

function fixture(client: MongoClient, reader: Parameters<typeof viewFixture>[0]) {
  const db = client.db(`joined_${randomUUID().replaceAll('-', '')}`);
  const commands: CommandStartedEvent[] = [];
  client.on('commandStarted', (event) => commands.push(event));
  const { definition, reader: seed } = viewFixture(reader);
  const store = new MongoGreenfieldProjectionStore({
    client,
    database: db.databaseName,
    projections: [
      { projectionName: definition.name, projectionGeneration: generation, directOnly: false, viewCollection: 'views', changesCollection: 'changes' }
    ]
  });
  const { process } = createGreenfieldProjectionCommitCoordinator({
    store,
    definitions: [{ definition, generation, joinSeedReaders: [seed], projectionChanges: 'changes' }]
  });
  return {
    db,
    commands,
    store,
    process,
    views: db.collection<Row>('views'),
    engine: db.collection<Row>('engine'),
    changes: db.collection<Row>('changes'),
    noMutations() {
      assert(!commands.some(({ commandName }) => ['insert', 'update', 'delete'].includes(commandName)));
    }
  };
}

export type JoinedFixture = ReturnType<typeof fixture>;

export async function qualify(
  reader: Parameters<typeof viewFixture>[0],
  check: (fixture: JoinedFixture) => Promise<void>,
  output?: string,
  evidence?: Record<string, unknown>
) {
  const uri = process.env.REDEMEINE_MONGO_URI;
  if (!uri) throw new Error('REDEMEINE_MONGO_URI required (replica set).');
  const client = new MongoClient(uri, { monitorCommands: true });
  const f = fixture(client, reader);
  let mongo;
  try {
    mongo = (await f.db.admin().command({ buildInfo: 1 })).version;
    await check(f);
  } finally {
    try {
      await f.store.close();
      assert(await f.db.dropDatabase());
      assert(!(await f.db.admin().listDatabases()).databases.some(({ name }) => name === f.db.databaseName));
    } finally {
      await client.close();
    }
  }
  if (output) {
    assert(process.env.REDEMEINE_GIT_SHA);
    assert.equal(mongo, process.env.REDEMEINE_EXPECTED_MONGO_VERSION);
    await writeFile(output, JSON.stringify({ ...evidence, gitSha: process.env.REDEMEINE_GIT_SHA, mongo, logicalCleanupVerified: true }), { flag: 'wx' });
  }
}
