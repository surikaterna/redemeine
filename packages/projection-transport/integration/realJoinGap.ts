import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Db, MongoClient } from 'mongodb';
import {
  createMongoJoinedSourceCommitStore,
  type MongoProjectionChangesRecord,
  type ProjectionDedupeRecord
} from '@redemeine/projection-runtime-store-mongodb';
import { createProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import type { State } from './joinMembershipFixture';
import { joinBindingConfiguration, seedJoinBinding } from './realJoinBinding';

function gapStore(db: Db, client: MongoClient) {
  const changeCollection = db.collection<MongoProjectionChangesRecord>('changes');
  const dedupeCollection = db.collection<ProjectionDedupeRecord>('progress');
  const { store, initialize } = createMongoJoinedSourceCommitStore<State>({
    scope: { projectionName: 'boards', projectionGeneration: 'g1' },
    collection: db.collection('views'),
    linkCollection: db.collection('scalar'),
    joinMembershipCollection: db.collection('members'),
    dedupeCollection,
    changeCollection,
    mongoClient: client
  });
  return { store, initialize, changeCollection, dedupeCollection };
}

export async function runJoinGap(db: Db, client: MongoClient) {
  const source = randomUUID();
  const queue = `${db.databaseName}.set`;
  const config = joinBindingConfiguration(true, true, source, queue, true);
  const setup = await seedJoinBinding(db, client, true, config.manifest, source, true);
  const { docs, links, sourceOrder } = setup;
  const { reader } = setup.indexed;
  const { store, initialize, changeCollection, dedupeCollection } = gapStore(db, client);
  const coordinator = createProjectionCommitCoordinator({
    ...config,
    queueBindingId: queue,
    sourceOrder,
    store,
    rangeReader: reader,
    maxCommits: 4,
    maxBytes: 100_000
  });
  await initialize();
  await sourceOrder.initialize();
  assert.equal(await sourceOrder.loadCoveredThrough(queue, source), null);
  await setup.indexed.collection.insertMany(setup.indexed.tail);
  const later = await reader.readCompleteRange({ sourceId: source, afterSequence: 1, throughSequence: 2, maxCommits: 1, maxBytes: 100_000 });
  assert.equal(later.status, 'complete');
  const result = await coordinator.process(later.commits[0]!.commit);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.deepEqual(result.processedSequences, [1, 2]);
  const views = (await docs.find().sort({ _id: 1 }).toArray()).map(({ state }) => state.visits.length);
  const membership = await links.findOne();
  const receipts = (await changeCollection.find().sort({ commitSequence: 1 }).toArray()).map(({ commitSequence }) => commitSequence);
  const covered = await sourceOrder.loadCoveredThrough(queue, source);
  assert.deepEqual(views, [2, 2, 1]);
  assert.deepEqual(membership?.targetDocumentIds, ['A', 'B', 'C']);
  assert.equal(membership?.revision, 2);
  assert.deepEqual(receipts, [1, 2]);
  assert.equal((await dedupeCollection.findOne({ sourceId: source }))?.commitSequence, 2);
  assert.equal(covered, 2);
  assert.equal(reader.getIndexName(), 'sourceRange');
  return {
    name: 'set-gap-attach',
    index: reader.getIndexName(),
    receipts,
    covered,
    views,
    membershipRevision: membership.revision,
    targets: membership.targetDocumentIds
  };
}
