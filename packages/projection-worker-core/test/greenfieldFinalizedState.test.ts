import { describe, expect, jest, test } from '@jest/globals';
import { type ProjectionJsonValue, replayProjectionChangeTransition } from '@redemeine/projection-runtime-core';
import { InMemoryGreenfieldProjectionStore } from '../../projection-runtime-store-inmemory/src';
import { createGreenfieldProjectionCommitCoordinator, type ProjectionCommitRegistryInput } from '../src';
import { Order, orderBinding, orderSource, type Placement, placements, scope, turn } from './greenfieldFixture';

type State = { fields: { a?: number; b?: number }; values: number[]; observed: string[]; blob?: string };
type Handlers = NonNullable<ProjectionCommitRegistryInput<State>['definition']['fromStream']>['handlers'];

const initial = (): State => ({ fields: { a: 1, b: 2 }, values: [1, 2], observed: [] });
const handlers: Handlers = {
  reorder(draft) {
    draft.fields = { b: 2, a: 1 };
  },
  reinsert(draft) {
    delete draft.fields.a;
    draft.fields.a = 1;
    draft.observed.push('reinserted');
  },
  moveRootField(draft) {
    const blob = draft.blob;
    delete draft.blob;
    if (blob !== undefined) draft.blob = blob;
  },
  moveValues(draft) {
    const values = draft.values;
    Reflect.deleteProperty(draft, 'values');
    draft.values = values;
  },
  observe(draft) {
    draft.observed = Object.keys(draft.fields);
  },
  observeRoot(draft) {
    draft.observed.push(Object.keys(draft).join(','));
  },
  equalArray(draft) {
    draft.values = [...draft.values];
  },
  netNoop(draft) {
    draft.values[0] = 3;
    draft.values[0] = 1;
  }
};

function setup(progressPlacement: Placement, history: boolean, state = initial()) {
  const store = new InMemoryGreenfieldProjectionStore({ views: [{ ...scope, targetDocumentId: 'existing', state }] });
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  const definitions: ProjectionCommitRegistryInput<State>[] = [
    {
      generation: scope.projectionGeneration,
      ...(history ? { projectionChanges: 'changes' } : {}),
      definition: {
        name: scope.projectionName,
        deduplication: { strategy: progressPlacement },
        initialState: initial,
        identity: () => 'existing',
        subscriptions: [],
        fromStream: { aggregate: { aggregateType: 'Direct' }, handlers: {} },
        joinStreams: [
          {
            aggregate: Order,
            handlers,
            candidateSelectors: Object.fromEntries(Object.keys(handlers).map((type) => [type, () => ['existing', 'missing']]))
          }
        ]
      }
    }
  ];
  const { process } = createGreenfieldProjectionCommitCoordinator({ store, definitions });
  return {
    store,
    write,
    process,
    target: (id: string) => store.inspectTarget({ ...scope, sourceId: orderSource, progressPlacement }, id)
  };
}

describe.each(placements)('finalized visits %s history=%s', (placement, history) => {
  test('a key-order-only change persists for an existing target without creating a join candidate', async () => {
    const f = setup(placement, history);
    expect(await f.process(turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['reorder']))).toMatchObject({ status: 'completed' });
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
    expect(existingReceipt!.transitions[0]).toMatchObject({ changeType: 'update', patch: [{ op: 'replace', path: '/fields' }] });
    const interim = replayProjectionChangeTransition(initial(), existingReceipt!.transitions[0]!);
    expect(replayProjectionChangeTransition(interim, existingReceipt!.transitions[1]!)).toEqual(existing!.state);
    expect(newReceipt!.transitions).toHaveLength(1);
    expect(newReceipt!.transitions[0]).toMatchObject({ changeType: 'create', eventIndex: 1 });
    const created = replayProjectionChangeTransition(undefined, newReceipt!.transitions[0]!);
    expect(created).toEqual(missing!.state);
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
    expect(replayed).toEqual(f.target('existing')!.state);
  });
});

test('history retains a meaningful edit alongside a key-only reorder without re-encoding the moved field', async () => {
  const f = setup('in_document', true);
  const input = turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['reinsert'], ['observe']);
  expect(await f.process(input)).toMatchObject({ status: 'completed' });
  const [receipt] = f.store.inspectHistory()[0]!.targets;
  expect(receipt!.transitions[0]!.patch).toEqual([{ op: 'add', path: '/observed/0', value: 'reinserted' }]);
  const replayed = replayProjectionChangeTransition(initial(), receipt!.transitions[0]!);
  expect(Object.keys((replayed as State).fields)).toEqual(['a', 'b']);
  const persisted = f.target('existing')!.state as State;
  expect(Object.keys(persisted.fields)).toEqual(['b', 'a']);
  expect(persisted.observed).toEqual(['b', 'a']);
  expect(replayProjectionChangeTransition(replayed, receipt!.transitions[1]!)).toEqual(persisted);
});

test.each([false, true])('a 9 MiB field can move twice while live handlers see every intermediate order (history=%s)', async (history) => {
  const before = { blob: 'x'.repeat(9 * 1024 * 1024), ...initial() };
  const f = setup('in_document', history, before);
  const input = turn(
    orderSource,
    0,
    'Order',
    orderBinding.aggregateId,
    ['moveRootField'],
    ['observeRoot'],
    ['moveValues'],
    ['observeRoot'],
    ['moveRootField'],
    ['observeRoot']
  );
  expect(await f.process(input)).toMatchObject({ status: 'completed' });
  const persisted = f.target('existing')!.state as State;
  const observations = ['fields,values,observed,blob', 'fields,observed,blob,values', 'fields,observed,values,blob'];
  expect(persisted.observed).toEqual(observations);
  expect(Object.keys(persisted)).toEqual(observations[2]!.split(','));
  expect(f.store.inspectHistory()).toHaveLength(Number(history));
  if (!history) return;
  const [receipt] = f.store.inspectHistory()[0]!.targets;
  expect(JSON.stringify(receipt).length).toBeLessThan(1500);
  let replayed: ProjectionJsonValue | undefined = before;
  for (const [index, transition] of receipt!.transitions.entries()) {
    const count = Math.floor((index + 1) / 2);
    if (index % 2 === 0) expect(transition).toMatchObject({ changeType: 'noop', patch: [] });
    replayed = replayProjectionChangeTransition(replayed, transition);
    expect(replayed).toEqual({ ...before, observed: observations.slice(0, count) });
  }
  expect(replayed).toEqual(persisted);
});

test.each([null, 1, 'same', true])('an unchanged primitive (%s) records noop but advances progress', async (state) => {
  const store = new InMemoryGreenfieldProjectionStore({ views: [{ ...scope, targetDocumentId: 'existing', state }] });
  const definition: ProjectionCommitRegistryInput<ProjectionJsonValue> = {
    generation: scope.projectionGeneration,
    projectionChanges: 'changes',
    definition: {
      name: scope.projectionName,
      deduplication: { strategy: 'in_document' },
      initialState: () => state,
      identity: () => 'existing',
      subscriptions: [],
      fromStream: { aggregate: Order, handlers: { noop() {} } }
    }
  };
  const { process } = createGreenfieldProjectionCommitCoordinator({ store, definitions: [definition] });
  expect(await process(turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['noop']))).toMatchObject({ status: 'completed' });
  const transition = store.inspectHistory()[0]!.targets[0]!.transitions[0]!;
  expect(transition).toMatchObject({ changeType: 'noop', patch: [] });
  expect(replayProjectionChangeTransition(state, transition)).toBe(state);
  expect(store.inspectTarget({ ...scope, sourceId: orderSource, progressPlacement: 'in_document' }, 'existing')).toMatchObject({
    state,
    sequence: 0,
    version: { revision: 2 }
  });
});
