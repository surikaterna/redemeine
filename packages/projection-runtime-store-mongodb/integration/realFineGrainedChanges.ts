import assert from 'node:assert/strict';
import { type CommandStartedEvent, type Db, type MongoClient } from 'mongodb';
import { MongoProjectionStore, type ProjectionDocumentRecord, type ProjectionDedupeRecord, type ProjectionLinkRecord } from '../src';
import { baselineOrder, legacyOrderWrite, orderCases, type Order } from '../test/fineGrainedChangeCases';

type Write = { q: Record<string, unknown>; u: Record<string, Record<string, unknown>> };

async function checkLegacyArraySet(store: MongoProjectionStore<Order>, writes: readonly Write[]): Promise<void> {
  const scenario = orderCases[0]!;
  await store.save('legacy', baselineOrder, { sequence: 0 });
  const result = await store.commitAtomicMany(legacyOrderWrite(scenario, 'legacy'));
  assert.equal(result.status, 'committed', JSON.stringify(result));
  assert.deepEqual(writes.at(-1)?.u.$set?.['state.lines'], scenario.expected.lines);
  assert.deepEqual(await store.load('legacy'), scenario.expected);

  const wrongLength = { ...baselineOrder, lines: baselineOrder.lines.slice(0, 2) };
  await store.save('legacy-guarded', wrongLength, { sequence: 0 });
  const request = legacyOrderWrite(scenario, 'legacy-guarded');
  const write = request.writes[0]!;
  const rejected = await store.commitAtomicMany({
    ...request,
    writes: [
      { ...write, documents: [{ mode: 'full', documentId: 'legacy-rollback', fullDocument: baselineOrder, checkpoint: { sequence: 1 } }, ...write.documents] }
    ]
  });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.failure.category, 'conflict');
  assert.deepEqual(await store.load('legacy-guarded'), wrongLength);
  assert.deepEqual(await store.getCheckpoint('legacy-guarded'), { sequence: 0 });
  assert.equal(await store.load('legacy-rollback'), null);
}

export async function checkRealFineGrainedChanges(db: Db, mongoClient: MongoClient): Promise<void> {
  const collection = db.collection<ProjectionDocumentRecord<Order>>('fine_grained_orders');
  const store = new MongoProjectionStore({
    collection,
    mongoClient,
    linkCollection: db.collection<ProjectionLinkRecord>('fine_grained_links'),
    dedupeCollection: db.collection<ProjectionDedupeRecord>('fine_grained_dedupe')
  });
  const writes: Write[] = [];
  const monitor = ({ commandName, command }: CommandStartedEvent): void => {
    if (commandName === 'update' && command.update === collection.collectionName) writes.push(...(command.updates as Write[]));
  };
  mongoClient.on('commandStarted', monitor);
  try {
    await checkLegacyArraySet(store, writes);
  } finally {
    mongoClient.off('commandStarted', monitor);
  }
}
