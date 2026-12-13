import { describe, expect, jest, test } from '@jest/globals';
import { createProjection, inherit } from '@redemeine/projection';
import {
  createProjection as coreProjection,
  MAX_JOIN_TARGETS,
  MAX_JOIN_TURN_KEYS,
  ProjectionJoinMembershipResultCapacityError,
  selectJoinTargets,
  type ProjectionEvent
} from '@redemeine/projection-runtime-core';
import { createInMemoryJoinedSourceCommitStore } from '../../projection-runtime-store-inmemory/src';
import {
  coordinator,
  definition,
  fixtureCoverage,
  fixtureOptions,
  fixtureRecording,
  joinedFixtureScope,
  orderId,
  snapshot,
  type State,
  turn
} from '../../projection-transport/integration/joinMembershipFixture';
import { fenceRequest, seedIds } from '../../projection-transport/integration/joinFenceWriteBudget';
import { applyFixtureTurn } from '../../projection-transport/integration/witnessFixtureTurn';

const makeStore = () => createInMemoryJoinedSourceCommitStore<State>(joinedFixtureScope);

const source = '00000000-0000-4000-8000-000000000010';
const root = { aggregateType: 'Board', initialState: {}, pure: { eventProjectors: {} } };
const order = {
  aggregateType: 'Order',
  types: { events: { add: 'wire.added' as const } },
  pure: {
    eventProjectors: {
      add: (_state: unknown, _event: { payload: { target: string } }) => {}
    }
  }
};
const event: ProjectionEvent = {
  aggregateType: 'Order',
  aggregateId: orderId,
  type: 'wire.added',
  sequence: 0,
  timestamp: '2026-11-19T00:00:00.000Z',
  payload: { target: 'B' }
};

function rejectLater(onRejection: () => void) {
  return {
    // biome-ignore lint/suspicious/noThenProperty: Exercise a non-Promise thenable.
    then(_resolve: unknown, reject: (error: Error) => void) {
      queueMicrotask(() => {
        onRejection();
        reject(new Error('late handler rejection'));
      });
    }
  };
}

describe.each(['public', 'core'] as const)('%s builder', (builder) => {
  test('normalizes aliases, copies selectors and works through registered native execution', async () => {
    const options = fixtureOptions(makeStore().store);
    const selectors = { add: (e: { payload: { target: string } }) => e.payload.target };
    const make = builder === 'public' ? createProjection<State> : coreProjection<State>;
    const projection = make('boards', (id) => ({ id, visits: [] }))
      .deduplication({ strategy: 'own_record' })
      .from(root, {})
      .joinRight(order, selectors)
      .join(order, {
        add(draft, e, ctx) {
          if (e.payload.target !== draft.id) return;
          ctx.subscribeTo(order, e.aggregateId);
        }
      })
      .build();
    selectors.add = () => 'changed';
    expect(Object.isFrozen(projection.joinStreams?.[0]?.candidateSelectors)).toBe(true);
    const runtime = coordinator({ ...options, definitions: [{ ...options.definitions[0]!, definition: projection }] });
    expect(await runtime.process(turn(source, 0, orderId, [['wire.added', { target: 'B' }]]))).toMatchObject({ status: 'completed' });
    const current = await snapshot(options.store, source, ['B', 'changed']);
    expect(current.joinMemberships?.[0]?.targetDocumentIds).toEqual(['B']);
    expect(current.targets.map(({ state }) => state)).toEqual([{ id: 'B', visits: [] }, null]);
  });

  test('refuses selectors without corresponding joined handlers', () => {
    const make = builder === 'public' ? createProjection<State> : coreProjection<State>;
    expect(() =>
      make('boards', (id) => ({ id, visits: [] }))
        .from(root, {})
        .joinRight(order, { add: () => 'A' })
        .join(order, {})
        .build()
    ).toThrow(/matching handlers/);
  });
});

test('a legacy build is valid but untyped registration still requires explicit deduplication', () => {
  const options = fixtureOptions(makeStore().store);
  const legacy = createProjection('boards', (id): State => ({ id, visits: [] }))
    .from(root, {})
    .build();
  expect(legacy).not.toHaveProperty('deduplication');
  // @ts-expect-error Exercise the runtime guard through an untyped caller.
  expect(() => coordinator({ ...options, definitions: [{ ...options.definitions[0]!, definition: legacy }] })).toThrow(
    /requires an explicit deduplication strategy/
  );
});

test('shared routing validates candidate values and isolates the handler event', () => {
  expect(
    selectJoinTargets(event, ['A', 'B'], (copy) => {
      copy.payload.target = 'C';
      return ['B', 'C', 'B'];
    })
  ).toEqual(['A', 'B', 'C']);
  expect(event.payload.target).toBe('B');
  // @ts-expect-error Exercise the runtime guard for untyped consumers.
  expect(() => selectJoinTargets(event, [], async () => 'B')).toThrow(/synchronous/);
  expect(() => selectJoinTargets(event, [], () => ['', 'B'])).toThrow(/candidate ID/);
  expect(() => selectJoinTargets(event, [], () => 'x'.repeat(1024 * 1024))).toThrow(/bytes/);
});

test('overlong selector arrays fail on length without walking entries', () => {
  const oversized = new Proxy(Array<string>(MAX_JOIN_TURN_KEYS + 1), {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) throw new Error('Oversized raw selector entry was read.');
      return Reflect.get(target, key, receiver);
    }
  });
  expect(() => selectJoinTargets(event, [], () => oversized)).toThrow(/turn routing exceeds capacity/);
});

test('set generations refuse manifest mismatch, unsupported stores, and in_document', () => {
  const { store } = makeStore();
  const options = fixtureOptions(store);
  expect(() => coordinator({ ...options, definitions: [{ ...options.definitions[0]!, definition: { ...definition(), joinMembership: undefined } }] })).toThrow(
    /immutable manifest/
  );
  expect(() =>
    coordinator({
      ...options,
      store: {
        loadProjectionSourceCommitSnapshot: store.loadProjectionSourceCommitSnapshot.bind(store),
        commitProjectionSourceCommit: store.commitProjectionSourceCommit.bind(store)
      }
    })
  ).toThrow(/capable store/);
  expect(() => coordinator(fixtureOptions(store, [], { strategy: 'in_document' }))).toThrow(/own_record or none/);
});

test('event candidates are computed once across OCC retry and not recomputed on replay', async () => {
  const { store } = makeStore();
  const select = jest.fn((e: { payload: { target: string } }) => e.payload.target);
  const projection = createProjection('boards', (id): State => ({ id, visits: [] }))
    .from(root, {})
    .join(order, {
      add(draft) {
        draft.visits.push('applied');
      }
    })
    .joinRight(order, { add: select })
    .deduplication({ strategy: 'own_record' })
    .buildCommitDefinition();
  const options = fixtureOptions(store);
  const commit = store.commitProjectionSourceCommit.bind(store);
  jest
    .spyOn(store, 'commitProjectionSourceCommit')
    .mockImplementationOnce(async () => ({
      version: 1,
      status: 'rejected',
      category: 'conflict',
      retryable: true,
      reason: 'synthetic conflict'
    }))
    .mockImplementation(commit);
  const runtime = coordinator({ ...options, definitions: [{ ...options.definitions[0]!, definition: projection }] });
  const input = turn(source, 0, orderId, [
    ['wire.added', { target: 'A' }],
    ['wire.added', { target: 'B' }]
  ]);
  expect(await runtime.process(input)).toMatchObject({ status: 'completed', definitions: [{ outcome: { attempts: 3 } }] });
  expect(await runtime.process(input)).toMatchObject({ status: 'completed', definitions: [{ outcome: { status: 'deduplicated' } }] });
  expect(select).toHaveBeenCalledTimes(2);
  expect((await snapshot(store, source, ['A', 'B'])).targets.map((doc) => doc.state?.visits)).toEqual([['applied'], ['applied']]);
});

test.each(['async handler', 'custom thenable'] as const)('rejects a joined %s before hooks or persistence', async (kind) => {
  const { store, readChanges } = makeStore();
  const options = fixtureOptions(store);
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  const advance = jest.spyOn(options.sourceOrder, 'advanceCoverage');
  const afterEach = jest.fn();
  const late = jest.fn();
  const projection = createProjection('boards', (id): State => ({ id, visits: [] }))
    .from(root, {})
    .join(order, {
      add:
        kind === 'async handler'
          ? async (draft, event, ctx) => {
              draft.visits.push('not persisted');
              await Promise.resolve();
              expect(() => ctx.subscribeTo(order, event.aggregateId)).toThrow('Projection handler context is closed.');
              late();
            }
          : (draft, event, ctx) => {
              draft.visits.push('not persisted');
              ctx.subscribeTo(order, event.aggregateId);
              return rejectLater(late);
            }
    })
    .joinRight(order, { add: (e) => e.payload.target })
    .hooks({ afterEach })
    .deduplication({ strategy: 'own_record' })
    .build();
  const runtime = coordinator({ ...options, definitions: [{ ...options.definitions[0]!, definition: projection }] });
  const input = turn(source, 0, orderId, [['wire.added', { target: 'B' }]]);
  expect(await runtime.process(input)).toMatchObject({ status: 'terminal', reason: 'Projection handler must be synchronous.' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(late).toHaveBeenCalledTimes(1);
  expect(afterEach).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(advance).not.toHaveBeenCalled();
  const current = await snapshot(store, source, ['B']);
  expect(current.targets[0]?.state).toBeNull();
  expect(current.joinMemberships?.[0]).toMatchObject({ revision: null, targetDocumentIds: [] });
  expect(current.ownRecordSequence).toBeNull();
  expect(await fixtureCoverage(options, input)).toBeNull();
  expect(readChanges()).toEqual([]);
});

test('over-budget routing fails before loading any view keys', async () => {
  const { store } = makeStore();
  const ids = Array.from({ length: 1024 }, (_, i) => `candidate-${i}`);
  const projection = createProjection('boards', (id): State => ({ id, visits: [] }))
    .from(root, {})
    .join(order, { add() {} })
    .joinRight(order, { add: () => ids })
    .deduplication({ strategy: 'own_record' })
    .buildCommitDefinition();
  const options = fixtureOptions(store);
  const loads = jest.spyOn(store, 'loadProjectionSourceCommitSnapshot');
  const runtime = coordinator({ ...options, definitions: [{ ...options.definitions[0]!, definition: projection }] });
  const result = await runtime.process(
    turn(
      source,
      0,
      orderId,
      Array.from({ length: 17 }, () => ['wire.added'])
    )
  );
  expect(result).toMatchObject({ status: 'terminal', reason: 'Joined turn routing exceeds capacity.' });
  expect(loads.mock.calls.every(([request]) => request.targetDocumentIds.length === 0)).toBe(true);
});

function oneShotThenable(onRead: () => void, onRejection: () => void, adopt: boolean) {
  let seen = false;
  const result = {
    // biome-ignore lint/suspicious/noThenProperty: The getter is callable only on its first observation.
    get then() {
      onRead();
      if (seen) return undefined;
      seen = true;
      return function (this: unknown, resolve: (value: unknown) => void, reject: (error: Error) => void) {
        expect(this).toBe(result);
        queueMicrotask(() => {
          onRejection();
          const error = new Error('late thenable rejection');
          if (adopt) resolve(Promise.reject(error));
          else reject(error);
        });
      };
    }
  };
  return result;
}

async function expectComposedRejection(
  prepared: boolean,
  recording: boolean,
  pending: 'extension' | 'inherited' | 'bare' | 'hook',
  kind: 'thenable' | 'promise' | 'adoption'
) {
  const { store, readChanges } = makeStore();
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  const options = fixtureRecording(
    fixtureOptions(
      prepared
        ? store
        : {
            joinMembershipCapability: store.joinMembershipCapability,
            projectionChangesCapability: store.projectionChangesCapability,
            loadProjectionSourceCommitSnapshot: store.loadProjectionSourceCommitSnapshot.bind(store),
            commitProjectionSourceCommit: store.commitProjectionSourceCommit.bind(store)
          }
    ),
    recording
  );
  const late = jest.fn();
  const onRead = jest.fn();
  const invalid = () =>
    kind !== 'promise'
      ? oneShotThenable(onRead, late, kind === 'adoption')
      : Promise.resolve().then(() => {
          late();
          throw new Error('late promise rejection');
        });
  const afterEach = jest.fn(() => (pending === 'hook' ? invalid() : undefined));
  const before = jest.fn((draft: State) => {
    draft.visits.push('inherited');
    return pending === 'inherited' || pending === 'bare' ? invalid() : undefined;
  });
  const after = jest.fn((draft: State) => {
    expect(draft.visits).toEqual(['inherited']);
    return pending === 'extension' ? invalid() : undefined;
  });
  const board = { ...root, initialState: { id: '', visits: [] }, applyToDraft: before, pure: { eventProjectors: { direct() {} } } };
  const projection = createProjection('boards')
    .mirror(board, { direct: pending === 'bare' ? inherit : inherit.extend(after) })
    .join(order, { add() {} })
    .joinRight(order, {})
    .hooks({ afterEach })
    .deduplication({ strategy: 'own_record' })
    .buildCommitDefinition();
  const input = turn(source, 0, 'B', [['direct']], 'Board');
  const runtime = coordinator({ ...options, definitions: [{ ...options.definitions[0]!, definition: projection }] });
  expect(await runtime.process(input)).toMatchObject({
    status: 'terminal',
    reason: `Projection ${pending === 'hook' ? 'afterEach' : 'handler'} must be synchronous.`
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(before).toHaveBeenCalledTimes(1);
  expect(after).toHaveBeenCalledTimes(pending === 'extension' || pending === 'hook' ? 1 : 0);
  expect(onRead).toHaveBeenCalledTimes(kind === 'promise' ? 0 : 1);
  expect(late).toHaveBeenCalledTimes(1);
  expect(afterEach).toHaveBeenCalledTimes(pending === 'hook' ? 1 : 0);
  expect(write).not.toHaveBeenCalled();
  expect(await fixtureCoverage(options, input)).toBeNull();
  expect(await snapshot(store, source, ['B'])).toMatchObject({
    targets: [{ revision: null, state: null }],
    ownRecordSequence: null,
    joinMemberships: [{ revision: null }]
  });
  expect(readChanges()).toEqual([]);
}

describe.each([true, false])('prepared=%s public composition', (prepared) => {
  describe.each([true, false])('recording=%s', (recording) => {
    test.each([
      ['inherited', 'thenable'],
      ['extension', 'thenable'],
      ['bare', 'thenable'],
      ['inherited', 'promise'],
      ['extension', 'promise'],
      ['inherited', 'adoption'],
      ['extension', 'adoption'],
      ['hook', 'adoption']
    ] as const)('rejects invalid %s result (%s) without persistence or escaped rejection', (pending, kind) =>
      expectComposedRejection(prepared, recording, pending, kind)
    );
  });
});

test('charges repeated target IDs in different rows to one in-memory snapshot budget', async () => {
  const { store } = makeStore();
  const exact = fenceRequest(Array.from({ length: MAX_JOIN_TURN_KEYS / MAX_JOIN_TARGETS }, () => seedIds));
  const extra = fenceRequest([seedIds.slice(0, 1)], 'extra');
  expect((await applyFixtureTurn(store, exact)).status).toBe('committed');
  expect((await applyFixtureTurn(store, extra)).status).toBe('committed');
  const links = exact.joinMembershipFences!.map(({ aggregateType, aggregateId }) => ({ aggregateType, aggregateId }));
  expect((await snapshot(store, source, [], links)).joinMemberships).toHaveLength(links.length);
  await expect(snapshot(store, source, [], [...links, { aggregateType: 'Order', aggregateId: 'extra-0' }])).rejects.toThrow(
    ProjectionJoinMembershipResultCapacityError
  );
});
