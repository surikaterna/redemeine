import { randomUUID } from 'node:crypto';
import {
  type ProjectionGreenfieldCommitPlan,
  type ProjectionGreenfieldCommitStore,
  type ProjectionGreenfieldSnapshot,
  ProjectionGreenfieldSnapshotError,
  type ProjectionGreenfieldViewVersion,
  projectionGreenfieldHistoryKey,
  projectionUuidToBase64Url22
} from '@redemeine/projection-runtime-core';
import { type BulkWriteResult, Collection, FindCursor, MongoClient, ObjectId } from 'mongodb';
import { InMemoryGreenfieldProjectionStore } from '../../projection-runtime-store-inmemory/src';
import { MongoGreenfieldProjectionStore } from '../src';

const scope = { projectionName: 'counter', projectionGeneration: 'one' };
const projections = ['one', 'two', 'direct'].map((projectionGeneration) => ({
  ...scope,
  projectionGeneration,
  viewCollection: projectionGeneration,
  directOnly: projectionGeneration === 'direct',
  changesCollection: 'changes'
}));
const sourceId = randomUUID();
const request = { ...scope, sourceId, progressPlacement: 'in_document' as const, targetDocumentIds: ['A', 'B'], routedMemberships: [] };
const version = { revision: 1, incarnation: 'first' };
const member = { aggregateType: 'Order', aggregateId: '1', targetDocumentIds: ['A'] };
const client = new MongoClient('mongodb://127.0.0.1:27017');
afterAll(() => client.close());

function plan(expectedVersion: ProjectionGreenfieldViewVersion | null, projectionGeneration = 'one', source = sourceId) {
  const identity = { ...scope, projectionGeneration, sourceId: source, commitId: randomUUID(), commitSequence: 0, applicationId: randomUUID() };
  const nextVersion = { ...version, revision: expectedVersion ? 2 : 1 };
  const view = { targetDocumentId: expectedVersion ? 'A' : 'C', state: { count: 2 }, expectedVersion, nextVersion };
  return {
    ...identity,
    progressPlacement: request.progressPlacement,
    sourceProgressKey: projectionUuidToBase64Url22(source),
    views: [view],
    members: [member],
    history: {
      ...identity,
      kind: 'changes',
      collection: 'changes',
      _id: projectionGreenfieldHistoryKey(identity, source, identity.commitId, identity.applicationId),
      targets: [
        { targetDocumentId: view.targetDocumentId, previousRevision: expectedVersion?.revision ?? null, revision: nextVersion.revision, transitions: [] }
      ]
    }
  } satisfies ProjectionGreenfieldCommitPlan;
}

function memoryStore(beforeStage: () => void) {
  const views = projections.flatMap((projection) =>
    request.targetDocumentIds.map((targetDocumentId) => ({ ...projection, targetDocumentId, version, state: {} }))
  );
  return new InMemoryGreenfieldProjectionStore({ views, projections, beforeStage });
}

// Keep the real snapshot, transaction, observation and write preparation paths. Only stub driver I/O.
function mongoStore(beforeStage: () => void) {
  jest.spyOn(FindCursor.prototype, 'toArray').mockImplementation(async () => request.targetDocumentIds.map((_id) => ({ _id, state: {}, ...version })));
  jest.spyOn(Collection.prototype, 'bulkWrite').mockImplementation(async () => {
    beforeStage();
    return { matchedCount: 1 } as BulkWriteResult;
  });
  jest.spyOn(Collection.prototype, 'insertMany').mockImplementation(async () => {
    beforeStage();
    return { acknowledged: true, insertedCount: 1, insertedIds: { 0: new ObjectId() } };
  });
  jest.spyOn(Collection.prototype, 'insertOne').mockImplementation(async () => {
    beforeStage();
    return { acknowledged: true, insertedId: new ObjectId() };
  });
  return new MongoGreenfieldProjectionStore({ client, database: 'logical', projections });
}

type Plan = ReturnType<typeof plan>;
const malformed: [string, (input: Plan) => ProjectionGreenfieldCommitPlan][] = [
  ['unknown scope', () => plan(null, 'unknown')],
  ['direct-only membership', () => plan(null, 'direct')],
  ['empty views', (p) => ({ ...p, views: [] })],
  ['duplicate target', (p) => ({ ...p, views: [...p.views, ...p.views] })],
  ['duplicate membership', (p) => ({ ...p, members: [member, member] })],
  ['duplicate member target', (p) => ({ ...p, members: [{ ...member, targetDocumentIds: ['A', 'A'] }] })],
  ['revision gap', (p) => ({ ...p, views: [{ ...p.views[0]!, nextVersion: { ...version, revision: 3 } }] })],
  ['incarnation change', (p) => ({ ...p, views: [{ ...p.views[0]!, nextVersion: { revision: 2, incarnation: 'other' } }] })],
  ['nonportable state', (p) => ({ ...p, views: [{ ...p.views[0]!, state: { count: -0 } }] })],
  ['wrong marker', (p) => ({ ...p, sourceProgressKey: projectionUuidToBase64Url22(randomUUID()) })],
  ['invalid sequence', (p) => ({ ...p, commitSequence: -1 })],
  ['wrong application', (p) => ({ ...p, applicationId: randomUUID() })],
  ['wrong collection', (p) => ({ ...p, history: { ...p.history, collection: 'other' } })],
  ['missing receipt', ({ history: _, ...p }) => p]
];

async function checkLifetime(store: ProjectionGreenfieldCommitStore, abort: boolean) {
  let escaped!: ProjectionGreenfieldSnapshot;
  const result = store.loadProjectionSourceCommitSnapshot(request, async (snapshot) => {
    escaped = snapshot;
    expect(await snapshot.loadMemberships([])).toEqual(new Map());
    if (abort) throw new Error('aborted');
  });
  if (abort) await expect(result).rejects.toThrow('aborted');
  else await result;
  await expect(escaped.loadMemberships([])).rejects.toThrow(ProjectionGreenfieldSnapshotError);
  if (abort) expect(await store.commitProjectionSourceCommit(plan(escaped.targets.get('A')!.version))).toMatchObject({ status: 'retryable' });
}

describe.each([memoryStore, mongoStore])('%p logical plans', (create) => {
  let store: ProjectionGreenfieldCommitStore;
  const staged = jest.fn();
  beforeEach(() => {
    staged.mockClear();
    store = create(staged);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    if (store instanceof MongoGreenfieldProjectionStore) await store.close();
  });

  const observe = () => store.loadProjectionSourceCommitSnapshot(request, async (snapshot) => snapshot.targets.get('A')!.version);

  test.each([true, false])('expires lazy reads on callback exit (abort: %s)', (abort) => checkLifetime(store, abort));

  test.each(malformed)('rejects %s before staging', async (_, change) => {
    expect(await store.commitProjectionSourceCommit(change(plan(await observe())))).toMatchObject({ status: 'terminal' });
    expect(staged).not.toHaveBeenCalled();
  });

  test('requires the exact observation, target, scope and inline marker', async () => {
    const observed = await observe();
    expect(Object.isFrozen(observed)).toBe(true);
    const other = await store.loadProjectionSourceCommitSnapshot(request, async (snapshot) => snapshot.targets.get('B')!.version);
    for (const invalid of [plan({ ...observed }), plan(other), plan(observed, 'two'), plan(observed, 'one', randomUUID())]) {
      expect(await store.commitProjectionSourceCommit(invalid)).toMatchObject({ status: 'retryable' });
    }
    expect(staged).not.toHaveBeenCalled();
    expect(await store.commitProjectionSourceCommit(plan(observed))).toEqual({ status: 'committed' });
    expect(staged).toHaveBeenCalledTimes(3);
  });

  test('inserts start at revision one', async () => {
    const insert = plan(null);
    insert.views[0]!.nextVersion.revision = 2;
    expect(await store.commitProjectionSourceCommit(insert)).toMatchObject({ status: 'terminal' });
    expect(staged).not.toHaveBeenCalled();
    expect(await store.commitProjectionSourceCommit(plan(null))).toEqual({ status: 'committed' });
    expect(staged).toHaveBeenCalledTimes(3);
  });
});

test('a late memory fault rolls back every row and preserves the observation for retry', async () => {
  let fail = true;
  const store = new InMemoryGreenfieldProjectionStore({
    projections,
    views: [{ ...scope, targetDocumentId: 'A', version, state: {} }],
    beforeStage(stage) {
      if (fail && stage === 'changes') throw new Error('late fault');
    }
  });
  const read = { ...request, progressPlacement: 'own_record' as const };
  const observed = await store.loadProjectionSourceCommitSnapshot(read, async (s) => s.targets.get('A')!.version);
  const write = { ...plan(observed), progressPlacement: read.progressPlacement };
  const mismatched = { ...write, history: { ...write.history, commitSequence: 1 } };
  expect(await store.commitProjectionSourceCommit(mismatched)).toMatchObject({ status: 'terminal' });
  expect(await store.commitProjectionSourceCommit(write)).toMatchObject({ status: 'retryable', reason: 'late fault' });
  expect(store.inspectTarget(read, 'A')).toEqual({ state: {}, version });
  expect(store.inspectEngine()).toEqual([]);
  expect(store.inspectHistory()).toEqual([]);
  fail = false;
  expect(await store.commitProjectionSourceCommit(write)).toEqual({ status: 'committed' });
  expect(await store.commitProjectionSourceCommit(write)).toMatchObject({ status: 'retryable' });
  expect(store.inspectTarget(read, 'A')).toEqual({ state: { count: 2 }, sequence: 0, version: write.views[0]!.nextVersion });
  expect(store.inspectMembers(scope, member)).toEqual(['A']);
  expect(store.inspectHistory()).toEqual([write.history]);
});
