import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { joinMembershipKey } from '@redemeine/projection-runtime-core';
import type { Db, Document, MongoClient } from 'mongodb';
import { createMongoJoinedSourceCommitStore } from '@redemeine/projection-runtime-store-mongodb';
import { path, snapshot, type State } from './joinMembershipFixture';

const scope = { projectionName: 'boards', projectionGeneration: 'set-generation' };
const key = joinMembershipKey(scope.projectionName, scope.projectionGeneration, path.aggregateType, path.aggregateId);
const valid = { _id: key, ...path, format: 'set-v1', targetDocumentIds: ['A', 'B'], revision: 1 };
function resources(db: Db, client: MongoClient, phase: string) {
  const sets = db.collection<Document & { _id: string }>(`${phase}_sets`);
  const views = db.collection(`${phase}_views`);
  const progress = db.collection(`${phase}_progress`);
  const changes = db.collection(`${phase}_changes`);
  const bootstrap = createMongoJoinedSourceCommitStore<State>({
    scope,
    mongoClient: client,
    joinMembershipCollection: db.collection(sets.collectionName),
    collection: db.collection(views.collectionName),
    linkCollection: db.collection(`${phase}_scalar`),
    dedupeCollection: db.collection(progress.collectionName),
    changeCollection: db.collection(changes.collectionName)
  });
  return {
    ...bootstrap,
    sets,
    views,
    progress,
    changes,
    noWrites: async () => assert.deepEqual(await Promise.all([views.countDocuments(), progress.countDocuments(), changes.countDocuments()]), [0, 0, 0])
  };
}

export async function runJoinInvalidRows(db: Db, client: MongoClient) {
  const ctx = resources(db, client, 'invalid');
  await ctx.initialize();
  const source = randomUUID();
  const load = () => snapshot(ctx.store, source);
  await ctx.sets.insertOne({ ...valid, targetDocumentIds: ['B', 'A'] });
  await assert.rejects(load, /sorted, unique IDs/);
  await ctx.noWrites();
  await ctx.sets.replaceOne({ _id: key }, valid);
  await client.db('admin').command({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: { failCommands: ['find'], errorCode: 50 } });
  await assert.rejects(load, { code: 50 });
  assert.deepEqual((await load()).joinMemberships?.[0]?.targetDocumentIds, valid.targetDocumentIds);
}
