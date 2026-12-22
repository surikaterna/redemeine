import { MongoProjectionStore, patch6902ToMongoUpdatePlan, type ProjectionDocumentRecord } from '../src';
import { baselineOrder, legacyOrderWrite, orderCases, type Order } from './fineGrainedChangeCases';
import { FakeMongoClient, createProjectionDedupeCollection, createProjectionLinkCollection, InMemoryMongoCollection } from './mocks';

test.each(orderCases)('legacy $name uses an array write and rejects a failed source guard', async (scenario) => {
  const collection = new InMemoryMongoCollection<ProjectionDocumentRecord<Order>>(true);
  const mongoClient = new FakeMongoClient();
  const store = new MongoProjectionStore({
    collection,
    mongoClient,
    linkCollection: createProjectionLinkCollection(),
    dedupeCollection: createProjectionDedupeCollection(),
    transactionOptions: { readConcern: 'local', writeConcern: { w: 1 } }
  });
  const request = legacyOrderWrite(scenario);
  const { patch, fullDocument } = request.writes[0]!.documents[0]!;
  expect(patch6902ToMongoUpdatePlan(patch, fullDocument)).not.toHaveProperty('orderedArraySet');
  await store.save(scenario.name, baselineOrder, { sequence: 0 });
  expect((await store.commitAtomicMany(request)).status).toBe('committed');
  expect(await store.load(scenario.name)).toEqual(scenario.expected);
  expect(collection.operationLog.filter(({ op }) => op === 'updateOne').at(-1)?.detail).toMatchObject({
    filter: { _id: scenario.name, $expr: { $cond: expect.any(Array) } },
    update: { $set: { 'state.lines': scenario.expected.lines } }
  });

  const wrongLength = { ...baselineOrder, lines: baselineOrder.lines.slice(0, 2) };
  await store.save('guarded', wrongLength, { sequence: 0 });
  expect((await store.commitAtomicMany(legacyOrderWrite(scenario, 'guarded'))).status).toBe('rejected');
  expect(await store.load('guarded')).toEqual(wrongLength);
  expect(await store.getCheckpoint('guarded')).toEqual({ sequence: 0 });
  expect(mongoClient.sessions).toHaveLength(2);
  for (const session of mongoClient.sessions) {
    expect(session.transactionOptionsLog[0]).toMatchObject({ readConcern: 'snapshot', writeConcern: { w: 'majority' } });
  }
});

test('an unknown atomic-many result is not proof of rollback or success', async () => {
  const collection = new InMemoryMongoCollection<ProjectionDocumentRecord<Order>>(true);
  const store = new MongoProjectionStore({
    collection,
    mongoClient: new FakeMongoClient({ unknownAfterCommitOnTransaction: 1 }),
    linkCollection: createProjectionLinkCollection(),
    dedupeCollection: createProjectionDedupeCollection()
  });
  const scenario = orderCases[0]!;
  await store.save(scenario.name, baselineOrder, { sequence: 0 });
  expect(await store.commitAtomicMany(legacyOrderWrite(scenario))).toMatchObject({
    status: 'rejected',
    failure: { category: 'transient', message: 'unknown commit result' }
  });
  expect(await store.load(scenario.name)).toEqual(scenario.expected);
  expect(await store.getCheckpoint(scenario.name)).toEqual({ sequence: 1 });
});
