import { expect, jest, test } from '@jest/globals';
import { InMemoryGreenfieldProjectionStore } from '../../projection-runtime-store-inmemory/src';
import { generation, viewFixture } from '../../projection-transport/integration/joinSeedFixture';
import { createTestDepot } from '../../testing/src/createTestDepot';
import { createGreenfieldProjectionCommitCoordinator } from '../src';
import { direct, fixture, Order, register, sailingSource, scope } from './greenfieldFixture';

function* generator() {
  yield 1;
}

async function* asyncGenerator() {
  yield 1;
}

const hidden = (value: unknown) => Object.defineProperty({}, 'bump', { value });
const join = { aggregate: Order, handlers: { bump: () => undefined } };
const generators = [generator, asyncGenerator, generator.bind(null), asyncGenerator.bind(null)];

test('captures hidden own_record once before applying the first turn', async () => {
  const entry = register('own_record', true);
  const get = jest.fn(() => ({ strategy: 'own_record' }));
  Object.defineProperty(entry.definition, 'deduplication', { enumerable: false, get });
  const store = new InMemoryGreenfieldProjectionStore();
  const coordinator = createGreenfieldProjectionCommitCoordinator({ store, definitions: [entry] });
  expect(await coordinator.process(direct(0, 'doc'))).toMatchObject({ status: 'completed' });
  expect(store.inspectTarget({ ...scope, sourceId: sailingSource, progressPlacement: 'own_record' }, 'doc')?.sequence).toBe(0);
  expect(store.inspectHistory()).toHaveLength(1);
  expect(get).toHaveBeenCalledTimes(1);
});

test('hidden set-v1 without joined streams fails both worker and depot registration', () => {
  const entry = register('own_record', true);
  const get = jest.fn(() => 'set-v1');
  Object.defineProperty(entry.definition, 'joinMembership', { enumerable: false, get });
  const store = new InMemoryGreenfieldProjectionStore();
  expect(() => createGreenfieldProjectionCommitCoordinator({ store, definitions: [entry] })).toThrow(/require a joined stream/);
  expect(get).toHaveBeenCalledTimes(1);
  expect(() => createTestDepot({ aggregates: [], projections: [entry.definition] })).toThrow(/require a joined stream/);
  expect(get).toHaveBeenCalledTimes(2);
  expect(store.inspectHistory()).toEqual([]);
});

function rejectRegistration(overrides: object, reason: RegExp) {
  const registration = register('own_record', true);
  Object.assign(registration.definition, overrides);
  const store = new InMemoryGreenfieldProjectionStore();
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  const load = jest.spyOn(store, 'loadProjectionSourceCommitSnapshot');
  expect(() => createGreenfieldProjectionCommitCoordinator({ store, definitions: [registration] })).toThrow(reason);
  expect(() => createTestDepot({ aggregates: [], projections: [registration.definition] })).toThrow(reason);
  expect(load).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(store.inspectHistory()).toEqual([]);
}

test.each(generators)('rejects %p throughout registration', (callback) => {
  const { fromStream } = register('own_record', true).definition;
  for (const overrides of [
    { identity: callback },
    { initialState: callback },
    { fromStream: { ...fromStream, handlers: hidden(callback) } },
    { hooks: Object.defineProperty({}, 'afterEach', { value: callback }) },
    { joinStreams: [{ ...join, handlers: hidden(callback) }] },
    { joinStreams: [{ ...join, candidateSelectors: hidden(callback) }] }
  ]) {
    rejectRegistration(overrides, /non-generator/);
  }
});

test.each(generators)('rejects %p as a seed initializer before reading or writing', (initialize) => {
  const read = jest.fn(async () => null);
  const { definition, reader } = viewFixture(read);
  const store = new InMemoryGreenfieldProjectionStore();
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  const initializer = Object.assign({ ...definition.joinInitializers![0]! }, { initialize });
  const definitions = [{ generation, definition: { ...definition, joinInitializers: [initializer] }, joinSeedReaders: [reader] }];
  expect(() => createGreenfieldProjectionCommitCoordinator({ store, definitions })).toThrow(/Join seed bindings/);
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test('rejects malformed callback tables and static subscriptions without running the projection', () => {
  const { fromStream } = register('own_record', true).definition;
  for (const overrides of [
    { identity: null },
    { initialState: 'state' },
    { initialState: class State {} },
    { hooks: [] },
    { hooks: { afterEach: false } },
    { fromStream: { ...fromStream, handlers: hidden(undefined) } },
    { joinStreams: [{ ...join, handlers: null }] },
    { joinStreams: [{ ...join, candidateSelectors: { bump: 42 } }] }
  ]) {
    rejectRegistration(overrides, /function|callback table/);
  }
  rejectRegistration({ subscriptions: [{ aggregate: Order, aggregateId: '42' }] }, /subscriptions/);
  rejectRegistration({ subscriptions: {} }, /subscriptions/);
});

test.each(['promise', 'thenable'])('observes a rejecting initialState %s once without publishing any progress', async (kind) => {
  const registration = register('own_record', true);
  const rejectLater = jest.fn((_resolve: unknown, reject: (error: Error) => void) => reject(new Error('late rejection')));
  const readThen = jest.fn(() => rejectLater);
  let promise: Promise<never> | undefined;
  const factory = jest.fn(() => {
    if (kind === 'thenable') return Object.defineProperty({}, 'then', { get: readThen });
    promise = Promise.reject(new Error('late rejection'));
    jest.spyOn(promise, 'then');
    return promise;
  });
  Object.assign(registration.definition, { initialState: factory });
  const f = fixture('own_record', registration);
  expect(await f.process(direct(0, 'A'))).toMatchObject({
    status: 'terminal',
    reason: 'Projection initialState must be synchronous.',
    processedSequences: []
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(factory).toHaveBeenCalledTimes(1);
  if (kind === 'thenable') {
    expect(readThen).toHaveBeenCalledTimes(1);
    expect(rejectLater).toHaveBeenCalledTimes(1);
  } else {
    expect(promise?.then).toHaveBeenCalledTimes(1);
  }
  expect(f.write).not.toHaveBeenCalled();
  expect(f.target('A', sailingSource)).toBeNull();
  expect(f.store.inspectHistory()).toEqual([]);
});

test('a wrapper returning a generator cannot advance progress', async () => {
  const registration = register('in_document', true);
  registration.definition.fromStream.handlers.bump = () => generator();
  const f = fixture('in_document', registration);
  expect(await f.process(direct(0, 'A'))).toMatchObject({ status: 'terminal', processedSequences: [] });
  expect(f.write).not.toHaveBeenCalled();
  expect(f.target('A', sailingSource)).toBeNull();
});

test('retains synchronous non-void handlers and captures own hooks once', async () => {
  const registration = register('in_document', true);
  registration.definition.fromStream.handlers.bump = (draft) => draft && draft.count++;
  const hook = jest.fn(() => 42);
  const get = jest.fn(() => hook);
  registration.definition.hooks = Object.defineProperty({}, 'afterEach', { get });
  const f = fixture('in_document', registration);
  await f.completed(direct(0, 'A'));
  expect(f.store.readView(scope, 'A')).toEqual({ id: 'A', count: 1 });
  expect(get).toHaveBeenCalledTimes(1);
  expect(hook).toHaveBeenCalledTimes(1);
  expect(() => createTestDepot({ aggregates: [], projections: [registration.definition] })).not.toThrow();
});
