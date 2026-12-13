import { randomUUID } from 'node:crypto';
import { expect, jest, test } from '@jest/globals';
import { createInMemoryJoinedSourceCommitStore } from '../../projection-runtime-store-inmemory/src';
import { evidence, fixtureRuntime, generation, read, type Backend, type State, viewFixture } from '../../projection-transport/integration/joinSeedFixture';
import { order } from '../../projection-transport/integration/joinSeedScenarios';

const makeStore = () => createInMemoryJoinedSourceCommitStore<State>({ projectionName: 'boards', projectionGeneration: generation, joinSeedVersion: 1 });

test.each([false, true])('rejects a promise-returning handler with a staged seed (compatibility=%s)', async (compatibility) => {
  const { store, readChanges } = makeStore();
  if (compatibility) Object.defineProperty(store, 'sourceCommitSnapshotCapability', { value: undefined });
  const backend: Backend = { store: () => store, history: async () => readChanges() };
  const provider = jest.fn(async () => null);
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  const { definition, reader } = viewFixture(provider);
  const hook = jest.fn();
  const stream = definition.joinStreams![0]!;
  const assign = stream.handlers.assign!;
  const late = jest.fn();
  const registration = definition.joinInitializers![0]!;
  const initializer = jest.fn(registration.initialize);
  const fixture = fixtureRuntime(backend, { reader, definition: {
    ...definition,
    joinInitializers: [{ ...registration, initialize: initializer }],
    hooks: { afterEach: hook },
    joinStreams: [{ ...stream, handlers: { ...stream.handlers, async assign(draft, event, ctx) {
      assign(draft, event, ctx);
      await Promise.resolve();
      late();
      draft.total = 999;
    } } }]
  } });
  const source = randomUUID();
  const commit = order(source, 0, [['assign', { to: 'A', amount: 5 }]]);
  expect(await fixture.start().process(commit)).toMatchObject({ status: 'terminal', reason: 'Projection handler must be synchronous.' });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(late).toHaveBeenCalledTimes(1);
  expect(provider).not.toHaveBeenCalled();
  expect(initializer).not.toHaveBeenCalled();
  expect(hook).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(fixture.coverage.has(source)).toBe(false);
  expect(await read(backend, source, 'A')).toMatchObject({
    row: { revision: null, targetDocumentIds: [] }, states: [null], progress: null
  });
  expect(await backend.history()).toEqual([]);
});

test.each([false, true])('initializer thenable is observed once and never writes (compatibility=%s)', async (compatibility) => {
  const { store, readChanges } = makeStore();
  if (compatibility) Object.defineProperty(store, 'sourceCommitSnapshotCapability', { value: undefined });
  const backend: Backend = { store: () => store, history: async () => readChanges() };
  const source = randomUUID();
  const { definition, reader } = viewFixture(async (id) => ({ state: { booking: { total: 25 } },
    provenance: evidence(id, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 0 }) }));
  const registration = definition.joinInitializers![0]!;
  const hook = jest.fn();
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  const resumed = jest.fn();
  const probes: number[] = [];
  const fixture = fixtureRuntime(backend, { reader, definition: { ...definition, hooks: { afterEach: hook },
    joinInitializers: [{ ...registration, initialize(draft) {
      draft.total = 999;
      const call = probes.push(0) - 1;
      return Object.defineProperty({}, 'then', { get() {
        probes[call] = probes[call]! + 1;
        if (probes[call] !== 1) return undefined;
        return (_resolve: unknown, reject: (error: Error) => void) => {
          resumed();
          reject(new Error('late initializer rejection'));
        };
      } });
    } }] } });
  expect(await fixture.start().process(order(source, 0, [['assign', { to: 'A', amount: 5 }]]))).toMatchObject({
    status: 'terminal', reason: 'Projection .onJoinInitialize() must be synchronous and may only mutate the draft.'
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(probes).toEqual(compatibility ? [1] : [1, 1]); // Native refreshes terminal results from a reused read set.
  expect(resumed).toHaveBeenCalledTimes(probes.length);
  expect(hook).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(fixture.coverage.has(source)).toBe(false);
  expect(await read(backend, source, 'A')).toMatchObject({ row: { revision: null }, states: [null], progress: null });
  expect(await backend.history()).toEqual([]);
});
