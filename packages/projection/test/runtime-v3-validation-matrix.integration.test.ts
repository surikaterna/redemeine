import { describe, expect, jest, test } from '@jest/globals';
import { createProjectionRouter, type ProjectionDefinitionLike, type ProjectionRouterEnvelope } from '../../projection-router-core/src';
import type { IProjectionStore } from '../../projection-runtime-core/src';
import { InMemoryGreenfieldProjectionStore, InMemoryProjectionStore } from '../../projection-runtime-store-inmemory/src';
import { createLiveMatrixFixture, createMongoRuntimeCoreStore } from '../../projection-runtime-store-mongodb/test/runtimeCoreStoreHarness';
import {
  createGreenfieldProjectionCommitCoordinator,
  createProjectionWorkerCore,
  type GreenfieldProjectionCommitCoordinatorOptions,
  type ProjectionWorkerCommit,
  type ProjectionWorkerDecision
} from '../../projection-worker-core/src';
import { orderBinding, scope, turn } from '../../projection-worker-core/test/greenfieldFixture';
import { createProjection } from '../src';

type View = { id: string; events: string[] };
type MatrixStore = GreenfieldProjectionCommitCoordinatorOptions['store'];
const sailingSource = '00000000-0000-4000-8000-000000000001';
const orderSource = '00000000-0000-4000-8000-000000000002';

function authored(visits: string[]) {
  const project = () => undefined;
  const sailing = { aggregateType: 'Sailing', pure: { eventProjectors: { attach: project, first: project, second: project, extra: project, third: project } } };
  const order = {
    aggregateType: 'Order',
    pure: {
      eventProjectors: {
        updated: (_state: unknown, _event: { payload: { targets: string[]; sequence: number } }) => undefined
      }
    }
  };
  function append(view: View, event: { type: string }) {
    visits.push(`${view.id}:${event.type}`);
    view.events.push(event.type);
  }
  return createProjection(scope.projectionName, (id): View => ({ id, events: [] }))
    .from(sailing, {
      attach(_view, _event, context) {
        context.subscribeTo(order, orderBinding.aggregateId);
      },
      first: append,
      second: append,
      extra: append,
      third: append
    })
    .identity((event) => (event.type === 'attach' ? ['A', 'B'] : 'A'))
    .join(order, {
      updated(view, event) {
        append(view, { type: `updated:${event.payload.sequence}` });
      }
    })
    .joinRight(order, { updated: (event) => event.payload.targets })
    .deduplication({ strategy: 'own_record' })
    .build();
}

function memoryFixture() {
  const store = new InMemoryGreenfieldProjectionStore();
  const read = (id: string, sourceId: string) => store.inspectTarget({ ...scope, sourceId, progressPlacement: 'own_record' }, id);
  return {
    store,
    members: async () => store.inspectMembers(scope, orderBinding),
    state: async (id: string) => {
      const target = read(id, orderSource);
      return target && { state: target.state, ...target.version };
    },
    marker: async (id: string, source: string) => read(id, source)?.sequence
  };
}

type MatrixFixture = ReturnType<typeof memoryFixture> | ReturnType<typeof createLiveMatrixFixture>;

async function snapshot(f: MatrixFixture) {
  const targets = await Promise.all(
    ['A', 'B', 'C', 'D'].map(async (id) => ({
      view: await f.state(id),
      sailing: await f.marker(id, sailingSource),
      order: await f.marker(id, orderSource)
    }))
  );
  return { members: await f.members(orderBinding), targets };
}

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

const primary = (seq: number, ...events: [string][]) => turn(sailingSource, seq, 'Sailing', 'Sailing1', ...events);

async function checkOrder(store: MatrixStore, process: ReturnType<typeof createGreenfieldProjectionCommitCoordinator>['process'], visits: string[]) {
  const load = jest.spyOn(store, 'loadProjectionSourceCommitSnapshot');
  const commit = store.commitProjectionSourceCommit.bind(store);
  const entered = barrier();
  const held = barrier();
  jest.spyOn(store, 'commitProjectionSourceCommit').mockImplementationOnce(async (plan) => {
    entered.release();
    await held.wait;
    return commit(plan);
  });
  // One owner, FIFO admission: hold the first publication while both successors queue.
  const first = process(primary(2, ['first']));
  await Promise.race([
    entered.wait,
    first.then(() => {
      throw new Error('First turn did not reach publication');
    })
  ]);
  const pending = Promise.all([first, process(primary(3, ['second'], ['extra'])), process(primary(4, ['third']))]);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(load).toHaveBeenCalledTimes(1);
    expect(visits).toEqual(['A:first']);
  } finally {
    held.release();
    await pending;
  }
  expect(await pending).toMatchObject([2, 3, 4].map((sequence) => ({ status: 'completed', processedSequences: [sequence] })));
  expect(visits).toEqual(['A:first', 'A:second', 'A:extra', 'A:third']);
}

async function checkUnified(f: MatrixFixture) {
  const visits: string[] = [];
  const store: MatrixStore = f.store;
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  const { process } = createGreenfieldProjectionCommitCoordinator({
    store,
    definitions: [{ generation: scope.projectionGeneration, definition: authored(visits) }]
  });
  expect(await process(primary(1, ['attach']))).toMatchObject({ status: 'completed', processedSequences: [1] });
  expect(await f.members(orderBinding)).toEqual(['A', 'B']);
  const update = turn(orderSource, 2, 'Order', orderBinding.aggregateId, ['updated', { targets: ['C', 'A', 'A'], sequence: 2 }]);
  expect(await process(update)).toMatchObject({ status: 'completed', processedSequences: [2] });
  const before = await snapshot(f);
  expect(before.members).toEqual(['A', 'B']);
  for (const [index, id] of ['A', 'B', 'C'].entries()) {
    expect(before.targets[index]).toMatchObject({
      view: { state: { id, events: ['updated:2'] } },
      sailing: id === 'C' ? undefined : 1,
      order: 2
    });
  }
  expect(before.targets[3]).toStrictEqual({ view: null, sailing: undefined, order: undefined });
  expect(visits).toEqual(['A:updated:2', 'B:updated:2', 'C:updated:2']);
  write.mockClear();
  expect(await process(update)).toMatchObject({ status: 'completed', processedSequences: [2] });
  expect(write).not.toHaveBeenCalled();
  write.mockRestore();
  expect(visits).toEqual(['A:updated:2', 'B:updated:2', 'C:updated:2']);
  expect(await snapshot(f)).toStrictEqual(before);

  visits.length = 0;
  await checkOrder(store, process, visits);
  const after = await snapshot(f);
  expect(after.targets[0]).toMatchObject({
    view: { state: { id: 'A', events: ['updated:2', 'first', 'second', 'extra', 'third'] } },
    sailing: 4,
    order: 2
  });
  expect(after.targets.slice(1)).toStrictEqual(before.targets.slice(1));
  expect(after.members).toEqual(['A', 'B']);
}

describe('RT3-13 unified authored fanout, replay and ordered commits', () => {
  test('inmemory', () => checkUnified(memoryFixture()));
  const live = process.env.REDEMEINE_MATRIX_MONGO_URI ? test : test.skip;
  live('live MongoDB (REDEMEINE_MATRIX_MONGO_URI)', async () => {
    const f = createLiveMatrixFixture();
    try {
      await checkUnified(f);
    } finally {
      await f.close();
    }
  });
});

type ProjectionState = {
  events: string[];
};

const projectionName = 'rt3-13-matrix';

const storeAdapters = [
  { name: 'inmemory', createStore: <TState>() => new InMemoryProjectionStore<TState>() },
  { name: 'mongodb', createStore: <TState>() => createMongoRuntimeCoreStore<TState>().store }
] as const;

const routerDefinition: ProjectionDefinitionLike = {
  projectionName,
  fromAggregateType: 'invoice',
  identity: (envelope) => envelope.sourceId,
  reverseRules: [
    {
      aggregateType: 'customer',
      targetIdentity: () => ['doc-rule', 'doc-fanout-shared']
    }
  ],
  reverseLinkMutations: (envelope) => {
    if (envelope.eventName === 'linked') {
      return [
        {
          op: 'add',
          aggregateType: envelope.sourceStream,
          aggregateId: envelope.sourceId,
          targetId: 'doc-link'
        },
        {
          op: 'add',
          aggregateType: envelope.sourceStream,
          aggregateId: envelope.sourceId,
          targetId: 'doc-fanout-shared'
        }
      ];
    }

    return [];
  }
};

function toEnvelope(sourceStream: string, sourceId: string, eventName: string, sequence: number): ProjectionRouterEnvelope {
  return {
    projectionName,
    sourceStream,
    sourceId,
    eventName,
    payload: { sequence }
  };
}

function toCommit(
  envelope: ProjectionRouterEnvelope,
  routeDecision: Awaited<ReturnType<ReturnType<typeof createProjectionRouter>['route']>>
): ProjectionWorkerCommit {
  return {
    definition: {
      projectionName: envelope.projectionName
    },
    message: {
      envelope,
      routeDecision
    }
  };
}

function watermarkWrite(name: string, total: number, sequence: number) {
  const checkpoint = { sequence, timestamp: `2026-04-09T00:00:${String(sequence).padStart(2, '0')}.000Z` };
  return {
    routingKeySource: `${projectionName}:doc-${total}` as const,
    documents: [{ documentId: `${name}-doc-${total}`, mode: 'full' as const, fullDocument: { total }, checkpoint }],
    dedupe: { upserts: [{ key: `${name}:dedupe:${sequence}`, checkpoint }] }
  };
}

function appendWorker(store: IProjectionStore<ProjectionState>) {
  return createProjectionWorkerCore({
    stateLoader: async ({ targetId }) => store.load(targetId),
    processor: async (context): Promise<ProjectionWorkerDecision> => {
      const payload = context.commit.message.envelope.payload as { sequence?: number };
      const sequence = payload.sequence ?? 0;
      const { eventName, sourceStream } = context.commit.message.envelope;

      for (const target of context.commit.message.routeDecision.targets) {
        const current = (await context.getProjectionState(target.targetId)) as ProjectionState | null;
        const nextState: ProjectionState = {
          events: [...(current?.events ?? []), sourceStream === 'invoice' ? eventName : `${eventName}:${sequence}`]
        };

        context.setProjectionState(target.targetId, nextState);
        await store.save(target.targetId, nextState, {
          sequence,
          timestamp: `2026-04-09T00:00:${String(sequence).padStart(2, '0')}.000Z`
        });
      }

      return { status: 'ack' };
    }
  });
}

describe('RT3-13 validation matrix: router + worker + stores', () => {
  for (const { name, createStore } of storeAdapters) {
    test(`router fanout (reverse + persisted links) with worker-core on ${name}`, async () => {
      const store: IProjectionStore<ProjectionState> = createStore<ProjectionState>();
      const router = createProjectionRouter();

      await router.route(routerDefinition, toEnvelope('customer', 'customer-1', 'linked', 1));

      const update = toEnvelope('customer', 'customer-1', 'updated', 2);
      const routed = await router.route(routerDefinition, update);

      expect(routed.targets).toEqual([
        { targetId: 'doc-link', laneKey: `${projectionName}:doc-link` },
        { targetId: 'doc-fanout-shared', laneKey: `${projectionName}:doc-fanout-shared` },
        { targetId: 'doc-rule', laneKey: `${projectionName}:doc-rule` }
      ]);

      await appendWorker(store).push(toCommit(update, routed));

      expect(await store.load('doc-link')).toEqual({ events: ['updated:2'] });
      expect(await store.load('doc-fanout-shared')).toEqual({ events: ['updated:2'] });
      expect(await store.load('doc-rule')).toEqual({ events: ['updated:2'] });
    });

    test(`worker-core persists same-lane order on ${name}`, async () => {
      const store = createStore<ProjectionState>();
      const router = createProjectionRouter();
      const commits: ProjectionWorkerCommit[] = [];
      for (const [index, event] of ['first', 'second', 'third'].entries()) {
        const envelope = toEnvelope('invoice', 'doc-lane', event, index + 1);
        commits.push(toCommit(envelope, await router.route(routerDefinition, envelope)));
      }
      await appendWorker(store).pushMany(commits);
      expect(await store.load('doc-lane')).toEqual({ events: ['first', 'second', 'third'] });
    });
  }
});

describe('RT3-13 validation matrix: watermark semantics', () => {
  for (const { name, createStore } of storeAdapters) {
    test(`commitAtomicMany highestWatermark and rejection semantics on ${name}`, async () => {
      const store = createStore<Record<string, unknown>>();
      const committed = await store.commitAtomicMany({
        mode: 'atomic-all',
        writes: [watermarkWrite(name, 1, 3), watermarkWrite(name, 2, 9)]
      });

      expect(committed.status).toBe('committed');
      expect(await store.load(`${name}-doc-1`)).toEqual({ total: 1 });
      expect(await store.load(`${name}-doc-2`)).toEqual({ total: 2 });
      expect(await store.getDedupeCheckpoint(`${name}:dedupe:9`)).toEqual({ sequence: 9, timestamp: '2026-04-09T00:00:09.000Z' });
      if (committed.status === 'committed') {
        expect(committed.highestWatermark).toEqual({ sequence: 9, timestamp: '2026-04-09T00:00:09.000Z' });
        expect(committed.byLaneWatermark?.[`${projectionName}:doc-1`]).toEqual({
          sequence: 3,
          timestamp: '2026-04-09T00:00:03.000Z'
        });
        expect(committed.byLaneWatermark?.[`${projectionName}:doc-2`]).toEqual({
          sequence: 9,
          timestamp: '2026-04-09T00:00:09.000Z'
        });
      }

      const rejected = await store.commitAtomicMany({
        mode: 'atomic-all',
        writes: []
      });

      expect(rejected).toEqual({
        status: 'rejected',
        highestWatermark: null,
        failedAtIndex: 0,
        failure: {
          category: 'terminal',
          code: 'invalid-request',
          message: 'no writes',
          retryable: false
        },
        reason: 'no writes',
        committedCount: 0
      });
    });
  }
});
