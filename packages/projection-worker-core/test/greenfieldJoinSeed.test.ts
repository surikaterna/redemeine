import { expect, jest, test } from '@jest/globals';
import { createProjection, type JoinSeedPosition, joinInitializer } from '@redemeine/projection';
import { InMemoryGreenfieldProjectionStore } from '../../projection-runtime-store-inmemory/src';
import { bindJoinSeedReader, createGreenfieldProjectionCommitCoordinator } from '../src';
import { orderBinding, orderSource, placements, portBinding, sailingSource, turn, uuid } from './greenfieldFixture';

const primary = { aggregateType: 'Sailing', initialState: {}, pure: { eventProjectors: {} } };
const order = Object.assign(() => undefined, { ...primary, ...orderBinding, initialState: { count: 0 } });
const port = { ...primary, ...portBinding };
const snapshot = joinInitializer(order, { from: 'snapshot' });
const named = joinInitializer(port, {
  from: 'projection',
  projection: createProjection('producer', () => ({ nested: { n: 0 } }))
    .from(port, {})
    .build()
});
const scope = { projectionName: 'summary', projectionGeneration: 'v1' };

function authored(strategy: (typeof placements)[number][0]) {
  return createProjection('summary', () => ({ count: 0, order: [] as string[] }))
    .from(primary, {
      attach(draft, event, context) {
        if (event.payload.invalid) {
          try {
            context.subscribeTo({ aggregateType: 'Invalid' }, 'X');
          } catch {
            /* Must poison the turn even when caught. */
          }
        }
        draft.order.push('handler');
        if (event.payload.both) {
          context.subscribeTo(snapshot, orderBinding.aggregateId);
          context.unsubscribeFrom(order, orderBinding.aggregateId);
          context.subscribeTo(named, portBinding.aggregateId);
        }
        if (event.payload.reattach) context.unsubscribeFrom(order, orderBinding.aggregateId);
        context.subscribeTo(event.payload.plain ? order : snapshot, orderBinding.aggregateId);
      }
    })
    .identity(({ payload }) => payload.targets as string[])
    .join(order, {
      delta(draft, _event, context) {
        if (context.joinSeedCoverage !== 'covered') draft.count++;
      }
    })
    .deduplication({ strategy })
    .onJoinInitialize(snapshot, (draft, seed) => {
      draft.order.push('snapshot');
      draft.count += seed.count;
    })
    .hooks({
      afterEach(draft) {
        draft.order.push('hook');
      }
    });
}

function seedOf(position: JoinSeedPosition, aggregateId = orderBinding.aggregateId) {
  return {
    state: { count: 32 },
    provenance: {
      ...orderBinding,
      aggregateId,
      documentId: aggregateId,
      from: 'snapshot' as const,
      seedName: 'Order',
      seedGeneration: 'g1',
      position
    }
  };
}
const proven = { kind: 'throughCommit', streamId: orderSource, commitSequence: 4 } as const;
const bind = (readOne: Parameters<typeof bindJoinSeedReader<typeof order, { count: number }>>[1]['readOne']) =>
  bindJoinSeedReader(snapshot, { seedGeneration: 'g1', policy: 'proven', readOne });
const attach = (payload: { both?: boolean; invalid?: boolean } = {}) =>
  turn(sailingSource, 0, 'Sailing', 'Sailing42', ['attach', { targets: ['A', 'B'], ...payload }]);

test.each(placements)('no selector required and target-local replay with %s, history %s', async (progressPlacement, history) => {
  const store = new InMemoryGreenfieldProjectionStore();
  const load = store.loadProjectionSourceCommitSnapshot.bind(store);
  let observing = false;
  jest.spyOn(store, 'loadProjectionSourceCommitSnapshot').mockImplementation(async (request, callback) => {
    observing = true;
    try {
      return await load(request, callback);
    } finally {
      observing = false;
    }
  });
  const read = jest.fn(async () => {
    expect(observing).toBe(false);
    return seedOf(proven);
  });
  const process = createGreenfieldProjectionCommitCoordinator({
    store,
    definitions: [
      {
        definition: authored(progressPlacement).build(),
        generation: 'v1',
        joinSeedReaders: [bind(read)],
        ...(history && { projectionChanges: 'changes' })
      }
    ]
  }).process;
  const input = attach();
  expect((await process(input)).status).toBe('completed');
  expect((await process(input)).status).toBe('completed');
  expect(read).toHaveBeenCalledTimes(1);
  expect(store.inspectMembers(scope, orderBinding)).toEqual(['A', 'B']);
  const forSource = (sourceId: string) => store.inspectTarget({ ...scope, sourceId, progressPlacement }, 'A');
  expect(forSource(sailingSource)).toMatchObject({ state: { count: 32, order: ['handler', 'snapshot', 'hook'] }, sequence: 0 });
  expect(forSource(orderSource)).not.toHaveProperty('sequence');
  const delta = await process(turn(orderSource, 4, 'Order', orderBinding.aggregateId, ['delta'], ['delta']));
  expect(delta).not.toHaveProperty('reason');
  expect(delta.status).toBe('completed');
  expect(forSource(orderSource)).toMatchObject({ state: { count: 32 }, sequence: 4 });
  expect(store.inspectHistory()).toHaveLength(history ? 2 : 0);
});

test.each(placements)('cached typed reattach persists proof across visits with %s, history %s', async (progressPlacement, history) => {
  const store = new InMemoryGreenfieldProjectionStore();
  const read = jest.fn(async () => seedOf(proven));
  const { process } = createGreenfieldProjectionCommitCoordinator({
    store,
    definitions: [
      {
        definition: authored(progressPlacement).build(),
        generation: 'v1',
        joinSeedReaders: [bind(read)],
        ...(history && { projectionChanges: 'changes' })
      }
    ]
  });
  const applied = await process(turn(sailingSource, 0, 'Sailing', 'Sailing42', ['attach', { targets: ['A'] }], ['attach', { targets: ['A'], reattach: true }]));
  expect(applied).toMatchObject({ status: 'completed' });
  expect(store.inspectEngine().find((row) => row.kind === 'members')).toMatchObject({
    targetDocumentIds: ['A'],
    seeds: [{ targetDocumentId: 'A', provenance: { position: proven } }]
  });
  const recorded = store.inspectHistory()[0]?.targets[0]?.transitions.map((event) => event.joinSeeds?.length);
  expect(recorded).toEqual(history ? [1, 1] : undefined);
  const covered = await process(turn(orderSource, 4, 'Order', orderBinding.aggregateId, ['delta']));
  expect(covered).toMatchObject({ status: 'completed' });
  expect(store.inspectTarget({ ...scope, sourceId: orderSource, progressPlacement }, 'A')).toMatchObject({
    sequence: 4,
    state: { count: 64 }
  });
  expect(read).toHaveBeenCalledTimes(1);
});

test('both explicit set siblings share effective-attach order after cancellation', async () => {
  const store = new InMemoryGreenfieldProjectionStore();
  const phases: string[] = [];
  const load = store.loadProjectionSourceCommitSnapshot.bind(store);
  jest.spyOn(store, 'loadProjectionSourceCommitSnapshot').mockImplementation(async (request, read) => {
    phases.push('observe');
    const result = await load(request, read);
    phases.push('closed');
    return result;
  });
  const reader = bindJoinSeedReader(named, {
    seedGeneration: 'g2',
    policy: 'bestEffort',
    async readOne(aggregateId) {
      phases.push('provider');
      return {
        state: { nested: { n: 10 } },
        provenance: {
          ...portBinding,
          aggregateId,
          documentId: aggregateId,
          from: 'projection',
          seedName: 'producer',
          seedGeneration: 'g2',
          position: { kind: 'unknown' }
        }
      };
    }
  });
  const definition = authored('own_record')
    .join(port, {})
    .joinRight(port, {})
    .onJoinInitialize(named, (draft, state) => {
      draft.order.push('named');
      draft.count += state.nested.n;
    })
    .build();
  const { process } = createGreenfieldProjectionCommitCoordinator({
    store,
    definitions: [
      {
        definition,
        generation: 'v1',
        joinSeedReaders: [bind(async () => seedOf(proven)), reader],
        projectionChanges: 'changes'
      }
    ]
  });
  expect((await process(attach({ both: true }))).status).toBe('completed');
  const provider = phases.indexOf('provider');
  expect(phases[provider - 1]).toBe('closed');
  expect(phases.slice(provider + 1)).toContain('observe');
  expect(store.inspectTarget({ ...scope, progressPlacement: 'own_record', sourceId: sailingSource }, 'B')?.state).toEqual({
    count: 42,
    order: ['handler', 'named', 'snapshot', 'hook']
  });
  expect(store.inspectHistory()[0]?.targets[0]?.transitions[0]?.joinSeeds?.map((seed) => seed.seedName)).toEqual(['producer', 'Order']);
});

test.each([
  [null, false, 'retryable'],
  [seedOf({ kind: 'unknown' }), false, 'retryable'],
  [seedOf(proven, 'another'), false, 'terminal'],
  [seedOf(proven), true, 'terminal']
] as const)('fails closed without publishing for %p (invalid intent: %s)', async (value, invalid, status) => {
  const store = new InMemoryGreenfieldProjectionStore();
  const read = jest.fn(async () => value);
  const { process } = createGreenfieldProjectionCommitCoordinator({
    store,
    definitions: [
      {
        definition: authored('in_document').build(),
        generation: 'v1',
        joinSeedReaders: [bind(read)],
        projectionChanges: 'changes'
      }
    ]
  });
  const result = await process(attach({ invalid }));
  expect(result.status).toBe(status);
  expect(read).toHaveBeenCalledTimes(invalid ? 0 : 1);
  expect(store.inspectEngine()).toEqual([]);
  expect(store.inspectHistory()).toEqual([]);
});

test('abort a timed-out seed read without publishing the draft', async () => {
  const store = new InMemoryGreenfieldProjectionStore();
  let observedSignal: AbortSignal | undefined;
  const { process } = createGreenfieldProjectionCommitCoordinator({
    store,
    definitions: [
      {
        definition: authored('own_record').build(),
        generation: 'v1',
        projectionChanges: 'changes',
        joinSeedReaders: [
          bind(async (_, signal) => {
            observedSignal = signal;
            return new Promise(() => {});
          })
        ]
      }
    ]
  });
  jest.useFakeTimers();
  try {
    const pending = process(attach());
    await jest.advanceTimersByTimeAsync(0);
    expect(observedSignal?.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(5001);
    expect(observedSignal?.aborted).toBe(true);
    expect(await pending).toMatchObject({ status: 'retryable' });
    expect(store.inspectEngine()).toEqual([]);
    expect(store.inspectHistory()).toEqual([]);
  } finally {
    jest.useRealTimers();
  }
});

test('an unqualified store cannot admit a seeded definition', () => {
  const store = {
    loadProjectionSourceCommitSnapshot: jest.fn<InMemoryGreenfieldProjectionStore['loadProjectionSourceCommitSnapshot']>(),
    commitProjectionSourceCommit: jest.fn<InMemoryGreenfieldProjectionStore['commitProjectionSourceCommit']>()
  };
  expect(() =>
    createGreenfieldProjectionCommitCoordinator({
      store,
      definitions: [
        {
          definition: authored('own_record').build(),
          generation: 'v1',
          joinSeedReaders: [bind(async () => seedOf(proven))]
        }
      ]
    })
  ).toThrow(/atomic seed store/);
  expect(store.loadProjectionSourceCommitSnapshot).not.toHaveBeenCalled();
});

test.each([
  { ...seedOf(proven).provenance, seedGeneration: 'different' },
  { ...seedOf(proven).provenance, position: { ...proven, streamId: uuid(44) } }
] as const)('rejects corrupt or mismatched persisted proof %p', async (provenance) => {
  const store = new InMemoryGreenfieldProjectionStore({
    views: [{ ...scope, targetDocumentId: 'A', state: { count: 32, order: [] } }],
    memberships: [{ ...scope, ...orderBinding, targetDocumentIds: ['A'], seeds: [{ targetDocumentId: 'A', provenance }] }]
  });
  const read = jest.fn(async () => seedOf(proven));
  const { process } = createGreenfieldProjectionCommitCoordinator({
    store,
    definitions: [
      {
        definition: authored('in_document').build(),
        generation: 'v1',
        joinSeedReaders: [bind(read)],
        projectionChanges: 'changes'
      }
    ]
  });
  expect((await process(turn(orderSource, 4, 'Order', orderBinding.aggregateId, ['delta']))).status).toBe('terminal');
  expect(read).not.toHaveBeenCalled();
  expect(store.inspectTarget({ ...scope, progressPlacement: 'in_document', sourceId: orderSource }, 'A')).not.toHaveProperty('sequence');
  expect(store.inspectHistory()).toEqual([]);
});

test.each(['producer', 'unrelated'])('width two fences named and opaque seed reads against %s', async (name) => {
  const producer = createProjection(name, () => ({ n: 0 }))
    .from(primary, {
      attach(draft) {
        draft.n++;
      }
    })
    .identity(() => 'producer-id')
    .deduplication({ strategy: 'in_document' })
    .build();
  const reader = bindJoinSeedReader(named, {
    seedGeneration: 'g2',
    policy: 'bestEffort',
    async readOne(aggregateId) {
      return {
        state: { nested: { n: 10 } },
        provenance: {
          ...portBinding,
          aggregateId,
          documentId: aggregateId,
          from: 'projection',
          seedName: 'producer',
          seedGeneration: 'g2',
          position: { kind: 'unknown' }
        }
      };
    }
  });
  const definition = authored('own_record')
    .join(port, {})
    .joinRight(port, {})
    .onJoinInitialize(named, () => {})
    .build();
  const independentContext = jest.fn(() => new InMemoryGreenfieldProjectionStore());
  const store = Object.assign(new InMemoryGreenfieldProjectionStore(), { independentContext });
  const read = jest.fn(async () => seedOf(proven));
  const source = { definition: producer, generation: 'v1' };
  const consumer = { definition, generation: 'v1', joinSeedReaders: [bind(read), reader] };
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  write.mockResolvedValueOnce({ status: 'retryable', reason: 'producer failed' });
  const coordinator = createGreenfieldProjectionCommitCoordinator({ definitionWidth: 2, store, definitions: [source, consumer] });
  expect((await coordinator.process(attach({ both: true }))).status).toBe('retryable');
  expect(read).not.toHaveBeenCalled();
  createGreenfieldProjectionCommitCoordinator({ definitionWidth: 2, store, definitions: [consumer, source] });
  expect(independentContext).not.toHaveBeenCalled();
});
