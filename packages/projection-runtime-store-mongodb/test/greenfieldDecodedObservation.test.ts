import { randomUUID } from 'node:crypto';
import { type ProjectionGreenfieldSnapshot, requestGreenfieldViewEdits } from '@redemeine/projection-runtime-core';
import { FindCursor, MongoClient } from 'mongodb';
import type { GreenfieldRow } from '../src/greenfield/namespaces';
import { type DecodedObservations, SnapshotRead } from '../src/greenfield/snapshot';

const client = new MongoClient('mongodb://127.0.0.1:27017');
const db = client.db('observations');
const ns = { views: db.collection<GreenfieldRow>('views'), engine: db.collection<GreenfieldRow>('engine'), directOnly: true };
const request = {
  projectionName: 'views',
  projectionGeneration: 'v1',
  sourceId: randomUUID(),
  progressPlacement: 'in_document' as const,
  targetDocumentIds: ['A'],
  routedMemberships: []
};

beforeEach(() => {
  requestGreenfieldViewEdits(request);
  const row = { _id: 'A', state: { count: 1 }, revision: 1, incarnation: 'i' };
  jest.spyOn(FindCursor.prototype, 'toArray').mockResolvedValue([row]);
});
afterEach(() => {
  jest.restoreAllMocks();
});
afterAll(() => client.close());

test.each([null, [], 1, 'bad', new Date()])('rejects malformed inline sourceProgress: %p', async (sourceProgress) => {
  jest.mocked(FindCursor.prototype.toArray).mockResolvedValue([{ _id: 'A', state: {}, revision: 1, incarnation: 'i', sourceProgress }]);
  await expect(new SnapshotRead(ns, request, {}).run(async () => undefined)).rejects.toThrow('sourceProgress');
});

test('only the exact open observation admits its decoded targets, including on speculative retries', async () => {
  const active: DecodedObservations = new WeakMap();
  const read = () => new SnapshotRead(ns, request, {}, active);
  let aborted!: ProjectionGreenfieldSnapshot;
  const completed = await read().run(async (snapshot) => {
    const target = snapshot.targets.get('A')!;
    expect(active.get(snapshot)?.has(target)).toBe(true);
    expect(active.get(snapshot)?.has({ ...target })).toBe(false);
    expect(active.has({ ...snapshot })).toBe(false);
    await expect(
      read().run(async (other) => {
        aborted = other;
        expect(active.get(other)?.has(target)).toBe(false);
        expect(active.get(snapshot)?.has(other.targets.get('A')!)).toBe(false);
        throw new Error('aborted');
      })
    ).rejects.toThrow('aborted');
    expect(active.has(aborted)).toBe(false);
    expect(active.get(snapshot)?.has(target)).toBe(true);
    return snapshot;
  });
  expect(active.has(completed)).toBe(false);
});

test('ordinary snapshots remain certified and a copied request cannot opt into hosted admission', async () => {
  const active: DecodedObservations = new WeakMap();
  await new SnapshotRead(ns, request, {}).run(async (snapshot) => {
    expect(Object.isFrozen(snapshot.targets.get('A')!.state)).toBe(true);
    expect(active.has(snapshot)).toBe(false);
  });
  await new SnapshotRead(ns, { ...request }, {}, active).run(async (snapshot) => {
    expect(active.has(snapshot)).toBe(false);
  });
});
