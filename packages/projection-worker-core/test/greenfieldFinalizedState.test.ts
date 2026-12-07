import { describe, expect, jest, test } from '@jest/globals';
import { type ProjectionJsonValue, replayProjectionChangeTransition } from '@redemeine/projection-runtime-core';
import { InMemoryGreenfieldProjectionStore } from '../../projection-runtime-store-inmemory/src';
import { createGreenfieldProjectionCommitCoordinator, type ProjectionCommitRegistryInput } from '../src';
import { Order, orderBinding, orderSource, type Placement, placements, scope, turn } from './greenfieldFixture';

type State = { fields: { a?: number; b?: number }; values: number[]; observed: string[]; blob?: string };
type Handlers = NonNullable<ProjectionCommitRegistryInput<State>['definition']['fromStream']>['handlers'];

const initial = (): State => ({ fields: { a: 1, b: 2 }, values: [1, 2], observed: [] });
const handlers: Handlers = {
  reorder(draft) { draft.fields = { b: 2, a: 1 }; },
  reinsert(draft) {
    delete draft.fields.a;
    draft.fields.a = 1;
    draft.observed.push('reinserted');
  },
  moveB(draft) {
    delete draft.fields.b;
    draft.fields.b = 2;
  },
  moveRootField(draft) {
    const blob = draft.blob;
    delete draft.blob;
    if (blob !== undefined) draft.blob = blob;
  },
  observe(draft) { draft.observed = Object.keys(draft.fields); },
  observeRoot(draft) { draft.observed = Object.keys(draft); },
  equalArray(draft) { draft.values = [...draft.values]; },
  netNoop(draft) {
    draft.values[0] = 3;
    draft.values[0] = 1;
  }
};

function setup(progressPlacement: Placement, history: boolean, state = initial()) {
  const store = new InMemoryGreenfieldProjectionStore({ views: [{ ...scope, targetDocumentId: 'existing', state }] });
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  const definitions: ProjectionCommitRegistryInput<State>[] = [{
    generation: scope.projectionGeneration, ...(history ? { projectionChanges: 'changes' } : {}),
    definition: {
      name: scope.projectionName, deduplication: { strategy: progressPlacement },
      initialState: initial, identity: () => 'existing', subscriptions: [],
      fromStream: { aggregate: { aggregateType: 'Direct' }, handlers: {} },
      joinStreams: [{
        aggregate: Order, handlers,
        candidateSelectors: Object.fromEntries(Object.keys(handlers).map((type) => [type, () => ['existing', 'missing']]))
      }]
    }
  }];
  const { process } = createGreenfieldProjectionCommitCoordinator({ store, definitions });
  return {
    store, write, process,
    target: (id: string) => store.inspectTarget({ ...scope, sourceId: orderSource, progressPlacement }, id)
  };
}

describe.each(placements)('finalized visits %s history=%s', (placement, history) => {
  test('a key-order-only change persists for an existing target without creating a join candidate', async () => {
    const f = setup(placement, history);
    expect(await f.process(turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['reorder'])))
      .toMatchObject({ status: 'completed' });
    expect(f.target('missing')).toBeNull();
    expect(f.target('existing')).toMatchObject({ sequence: 0, version: { revision: 2 } });
    expect(Object.keys((f.target('existing')!.state as State).fields)).toEqual(['b', 'a']);
  });

  test('the second handler sees the reordered replacement on both existing and provisional targets', async () => {
    const f = setup(placement, history);
    const input = turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['reorder'], ['observe']);
    expect(await f.process(input)).toMatchObject({ status: 'completed' });
    const existing = f.target('existing');
    const missing = f.target('missing');
    expect(existing).toMatchObject({ state: { observed: ['b', 'a'] }, sequence: 0, version: { revision: 2 } });
    expect(missing).toMatchObject({ state: { observed: ['b', 'a'] }, sequence: 0, version: { revision: 1 } });
    expect(Object.keys((existing!.state as State).fields)).toEqual(['b', 'a']);
    expect(f.store.inspectHistory()).toHaveLength(Number(history));
    if (!history) return;
    const [existingReceipt, newReceipt] = f.store.inspectHistory()[0]!.targets;
    expect(existingReceipt!.transitions[0]).toMatchObject({ changeType: 'update',
      patch: [{ op: 'replace', path: '/fields' }] });
    const interim = replayProjectionChangeTransition(initial(), existingReceipt!.transitions[0]!);
    expect(Object.keys((interim as State).fields)).toEqual(['b', 'a']);
    expect(JSON.stringify(replayProjectionChangeTransition(interim, existingReceipt!.transitions[1]!)))
      .toBe(JSON.stringify(existing!.state));
    expect(newReceipt!.transitions).toHaveLength(1);
    expect(newReceipt!.transitions[0]).toMatchObject({ changeType: 'create', eventIndex: 1 });
    const created = replayProjectionChangeTransition(undefined, newReceipt!.transitions[0]!);
    expect(Object.keys((created as State).fields)).toEqual(['b', 'a']);
    expect(JSON.stringify(created)).toBe(JSON.stringify(missing!.state));
  });

  test('equal array replacement retains its capture; net-noop advances only the existing target', async () => {
    const f = setup(placement, history);
    const input = turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['equalArray'], ['netNoop']);
    expect(await f.process(input)).toMatchObject({ status: 'completed' });
    expect(await f.process(input)).toMatchObject({ status: 'completed' });
    expect(f.target('missing')).toBeNull();
    expect(f.target('existing')).toMatchObject({ state: initial(), sequence: 0, version: { revision: 2 } });
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.write.mock.lastCall?.[0].views.map(({ targetDocumentId }) => targetDocumentId)).toEqual(['existing']);
    expect(f.store.inspectHistory()).toHaveLength(Number(history));
    if (!history) return;
    const [receipt] = f.store.inspectHistory()[0]!.targets;
    expect(receipt!.transitions).toMatchObject([
      { changeType: 'update', patch: [{ op: 'replace', path: '/values', value: [1, 2] }] },
      { changeType: 'noop', patch: [] }
    ]);
    const replayed = receipt!.transitions.reduce<ProjectionJsonValue | undefined>(replayProjectionChangeTransition, initial());
    expect(JSON.stringify(replayed)).toBe(JSON.stringify(f.target('existing')!.state));
  });
});

test('history replays order even when Immer omits a delete/reinsert alongside a captured edit', async () => {
  const f = setup('in_document', true);
  const input = turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['reinsert'], ['observe']);
  expect(await f.process(input)).toMatchObject({ status: 'completed' });
  const [receipt] = f.store.inspectHistory()[0]!.targets;
  expect(receipt!.transitions[0]!.patch).toEqual([
    { op: 'add', path: '/observed/0', value: 'reinserted' },
    { op: 'remove', path: '/fields/a' },
    { op: 'add', path: '/fields/a', value: 1 }
  ]);
  const replayed = replayProjectionChangeTransition(initial(), receipt!.transitions[0]!);
  expect(Object.keys((replayed as State).fields)).toEqual(['b', 'a']);
  expect(JSON.stringify(replayProjectionChangeTransition(replayed, receipt!.transitions[1]!)))
    .toBe(JSON.stringify(f.target('existing')!.state));
});

test('two nested reorders in a 9 MiB view record only the moved fields, and replay every event exactly', async () => {
  const before = { ...initial(), blob: 'x'.repeat(9 * 1024 * 1024) };
  const f = setup('in_document', true, before);
  const input = turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['reinsert'], ['observe'], ['moveB']);
  expect(await f.process(input)).toMatchObject({ status: 'completed' });
  const [receipt] = f.store.inspectHistory()[0]!.targets;
  expect(receipt!.transitions[2]!.patch).toEqual([{ op: 'remove', path: '/fields/b' }, { op: 'add', path: '/fields/b', value: 2 }]);
  expect(JSON.stringify(receipt).length).toBeLessThan(1024);
  const replayed = receipt!.transitions.reduce<ProjectionJsonValue | undefined>(replayProjectionChangeTransition, before);
  expect((replayed as State).observed).toEqual(['b', 'a']);
  expect(Object.keys((replayed as State).fields)).toEqual(['a', 'b']);
  expect(JSON.stringify(replayed)).toBe(JSON.stringify(f.target('existing')!.state));
});

test('an actual root reorder is visible to the next visit and uses field moves in history', async () => {
  const before = { blob: 'small', ...initial() };
  const f = setup('in_document', true, before);
  const input = turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['moveRootField'], ['observeRoot']);
  expect(await f.process(input)).toMatchObject({ status: 'completed' });
  const [receipt] = f.store.inspectHistory()[0]!.targets;
  const [first, second] = receipt!.transitions;
  expect(first!.patch).toEqual([{ op: 'remove', path: '/blob' }, { op: 'add', path: '/blob', value: 'small' }]);
  const replayed = replayProjectionChangeTransition(replayProjectionChangeTransition(before, first!), second!);
  expect((replayed as State).observed).toEqual(['fields', 'values', 'observed', 'blob']);
  expect(JSON.stringify(replayed)).toBe(JSON.stringify(f.target('existing')!.state));
});

test.each([null, 1, 'same', true])('an unchanged primitive (%s) records noop but advances progress', async (state) => {
  const store = new InMemoryGreenfieldProjectionStore({ views: [{ ...scope, targetDocumentId: 'existing', state }] });
  const definition: ProjectionCommitRegistryInput<ProjectionJsonValue> = {
    generation: scope.projectionGeneration, projectionChanges: 'changes',
    definition: {
      name: scope.projectionName, deduplication: { strategy: 'in_document' }, initialState: () => state,
      identity: () => 'existing', subscriptions: [], fromStream: { aggregate: Order, handlers: { noop() {} } }
    }
  };
  const { process } = createGreenfieldProjectionCommitCoordinator({ store, definitions: [definition] });
  expect(await process(turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['noop']))).toMatchObject({ status: 'completed' });
  const transition = store.inspectHistory()[0]!.targets[0]!.transitions[0]!;
  expect(transition).toMatchObject({ changeType: 'noop', patch: [] });
  expect(replayProjectionChangeTransition(state, transition)).toBe(state);
  expect(store.inspectTarget({ ...scope, sourceId: orderSource, progressPlacement: 'in_document' }, 'existing'))
    .toMatchObject({ state, sequence: 0, version: { revision: 2 } });
});
