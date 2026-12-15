import { randomUUID } from 'node:crypto';
import { type ProjectionGreenfieldCommitPlan, projectionUuidToBase64Url22 } from '@redemeine/projection-runtime-core';
import { Collection, MongoClient, Timestamp } from 'mongodb';
import { MongoGreenfieldProjectionStore } from '../src';
import { ViewCapacityProofs } from '../src/greenfield/viewCapacity';
import * as writes from '../src/greenfield/writes';

const sourceId = randomUUID();
function plan(projectionName: string, direct = false): ProjectionGreenfieldCommitPlan {
  const expectedVersion = direct ? { revision: 1, incarnation: 'first' } : null;
  return {
    projectionName,
    projectionGeneration: 'v1',
    sourceId,
    sourceProgressKey: projectionUuidToBase64Url22(sourceId),
    applicationId: randomUUID(),
    commitId: randomUUID(),
    commitSequence: 0,
    progressPlacement: 'in_document',
    members: [],
    views: [{ targetDocumentId: 'A', state: null, expectedVersion, nextVersion: { revision: direct ? 2 : 1, incarnation: 'first' } }]
  };
}
const left = plan('P');
const right = plan('Q');
const client = new MongoClient('mongodb://127.0.0.1:27017');
afterEach(() => {
  jest.restoreAllMocks();
});
afterAll(() => client.close());

test('only proven existing unconstrained collections qualify across the entire direct registry', async () => {
  const sessions = jest.spyOn(client, 'startSession');
  const store = new MongoGreenfieldProjectionStore({
    client,
    database: 'contexts',
    projections: [left, right].map((scope) => ({ ...scope, viewCollection: scope.projectionName, directOnly: true }))
  });
  const options = jest.spyOn(Collection.prototype, 'options').mockResolvedValue({});
  const indexes = jest.spyOn(Collection.prototype, 'indexes').mockResolvedValue([{ name: '_id_', key: { _id: 1 } }]);
  options.mockResolvedValueOnce({}).mockRejectedValueOnce(Error('missing second view'));
  expect(await store.existingDirectContext([left, right])).toBeUndefined();
  options.mockResolvedValueOnce({ collation: { locale: 'en' } });
  expect(await store.existingDirectContext([left])).toBeUndefined();
  indexes.mockResolvedValueOnce([{ name: '_id_' }, { name: 'unique', unique: true }]);
  expect(await store.existingDirectContext([left])).toBeUndefined();
  expect(await store.existingDirectContext([{ ...left, progressPlacement: 'own_record' }])).toBeUndefined();
  expect(sessions).toHaveBeenCalledTimes(1);
  expect(await store.existingDirectContext([left, right])).toBeDefined();
  expect(await store.existingDirectContext([left, right])).toBeDefined();
  expect(sessions).toHaveBeenCalledTimes(2);
  await store.close();
});

function owner() {
  const sessions = jest.spyOn(client, 'startSession');
  const store = new MongoGreenfieldProjectionStore({
    client,
    database: 'contexts',
    projections: [left, right].map((scope) => ({
      ...scope,
      viewCollection: scope.projectionName,
      directOnly: true
    }))
  });
  expect(store.independentContext(left, left)).toBeUndefined();
  const sibling = store.independentContext(left, right)!;
  store.independentContext(right, left);
  expect(sessions).toHaveBeenCalledTimes(2);
  const [a, b] = sessions.mock.results.map(({ value }) => value);
  const body = jest.spyOn(writes, 'writeTransaction').mockResolvedValue(undefined);
  const p = jest.spyOn(a, 'commitTransaction').mockRejectedValue(new Error('P uncertain'));
  const q = jest.spyOn(b, 'commitTransaction').mockRejectedValue(new Error('Q uncertain'));
  return { store, sibling, p, q, a, b, body };
}

test('partial proof retains only the remaining original session and carries its time into the other context', async () => {
  const { store, sibling, p, q, a, b, body } = owner();
  const both = await Promise.all([store.commitProjectionSourceCommit(left), sibling.commitProjectionSourceCommit(right)]);
  expect(both.map((outcome) => outcome.status)).toEqual(['unresolved', 'unresolved']);
  p.mockResolvedValue(undefined);
  expect(await store.resolvePendingCommit()).toEqual({ status: 'unresolved', reason: 'Q uncertain' });
  await expect(store.close()).rejects.toThrow('unresolved');
  expect(await store.commitProjectionSourceCommit(left)).toMatchObject({ status: 'unresolved' });
  expect(body).toHaveBeenCalledTimes(2);
  q.mockResolvedValue(undefined);
  const later = new Timestamp({ t: 10, i: 1 });
  b.advanceOperationTime(later);
  expect(await store.resolvePendingCommit()).toEqual({ status: 'committed' });
  expect(await store.resolvePendingCommit()).toEqual({ status: 'idle' });
  expect(p).toHaveBeenCalledTimes(3);
  expect(q).toHaveBeenCalledTimes(5);
  await store.close();
  expect(a.operationTime).toEqual(later);
});

test('an unknown direct update blocks both contexts, even while the other transaction drains and resolves', async () => {
  const { store, sibling, q, body } = owner();
  jest.spyOn(ViewCapacityProofs.prototype, 'require').mockImplementation((ns, plan, view) => ({
    ns, version: view.expectedVersion!, targetId: view.targetDocumentId, markerKey: plan.sourceProgressKey, retainedBytes: 10
  }));
  const direct = jest.spyOn(Collection.prototype, 'updateOne').mockRejectedValue(new Error('direct unknown'));
  let release!: () => void;
  body.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  const transaction = sibling.commitProjectionSourceCommit(right);
  await expect(sibling.commitProjectionSourceCommit(right)).rejects.toThrow('busy');
  expect(await store.commitProjectionSourceCommit(plan('P', true))).toMatchObject({ status: 'unresolved' });
  await expect(store.resolvePendingCommit()).rejects.toThrow('busy');
  await expect(store.close()).rejects.toThrow('busy');
  release();
  expect(await transaction).toMatchObject({ status: 'unresolved' });
  q.mockResolvedValue(undefined);
  for (let i = 0; i < 2; i++) {
    expect(await store.resolvePendingCommit()).toEqual({ status: 'unresolved', reason: 'direct unknown' });
    expect(await sibling.commitProjectionSourceCommit(right)).toMatchObject({ status: 'unresolved' });
    await expect(store.close()).rejects.toThrow('unresolved');
  }
  expect(body).toHaveBeenCalledTimes(1);
  expect(q).toHaveBeenCalledTimes(3);
  expect(direct).toHaveBeenCalledTimes(1);
});

test.each(['joined', 'own_record', 'shared history'])('rejects shared physical scope before allocating a second session: %s', async (kind) => {
  const sessions = jest.spyOn(client, 'startSession');
  const store = new MongoGreenfieldProjectionStore({
    client,
    database: 'contexts',
    projections: [left, right].map((scope) => ({
      ...scope,
      viewCollection: scope.projectionName,
      directOnly: kind !== 'joined',
      ...(kind === 'shared history' && { changesCollection: 'changes' })
    }))
  });
  const progressPlacement = kind === 'own_record' ? 'own_record' : 'in_document';
  expect(store.independentContext({ ...left, progressPlacement }, { ...right, progressPlacement })).toBeUndefined();
  expect(sessions).toHaveBeenCalledTimes(1);
  await store.close();
});
