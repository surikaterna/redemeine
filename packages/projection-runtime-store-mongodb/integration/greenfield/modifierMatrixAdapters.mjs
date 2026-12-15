import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';

export const scope = { projectionName: 'modifier_matrix', projectionGeneration: 'g1' };
export const sourceId = '00000000-0000-4000-8000-000000000001';
export const targetId = 'target';
export const joinedId = 'joined';
const aggregate = (aggregateType) => ({ aggregateType, initialState: {}, pure: { eventProjectors: {} } });
const direct = aggregate('Order');
const joined = aggregate('Shipment');

export async function loadAdapter(root, legacy) {
  const load = (name, file = 'index.ts') => import(pathToFileURL(join(root, 'packages', name, 'src', file)).href);
  if (!legacy) {
    const tsconfig = join(root, 'packages/projection-transport/tsconfig.json');
    const source = register({ namespace: 'greenfield-matrix-candidate', tsconfig });
    const candidate = (path) => source.import(pathToFileURL(join(root, 'packages', path)).href, import.meta.url);
    const [core, { composeOwnedGreenfieldMongo }] = await Promise.all([
      candidate('projection-runtime-core/src/index.ts'),
      candidate('projection-transport/src/ownedGreenfieldMongo.ts')
    ]);
    return { legacy, core, composeOwnedGreenfieldMongo };
  }
  const [core, store, { executeProjectionDefinition }, { createProjectionLaneScheduler }] = await Promise.all([
    load('projection-runtime-core'),
    load('projection-runtime-store-mongodb'),
    load('projection-worker-core', 'projectionDefinitionExecutor.ts'),
    load('projection-worker-core', 'targetLaneScheduler.ts')
  ]);
  return { legacy, core, store, executeProjectionDefinition, createProjectionLaneScheduler };
}

export function turn(route, scenario) {
  return {
    streamId: sourceId,
    commitId: randomUUID(),
    commitSequence: 11,
    events: scenario.visits.map((_, eventIndex) => ({
      eventId: randomUUID(),
      eventIndex,
      type: `visit${eventIndex}`,
      streamVersion: eventIndex + 1,
      aggregateType: route === 'join' ? joined.aggregateType : direct.aggregateType,
      aggregateId: route === 'join' ? joinedId : targetId,
      payload: {},
      timestamp: '2026-12-07T00:00:00.000Z'
    }))
  };
}

export function callbacks(scenario, observed) {
  const handlers = Object.fromEntries(
    scenario.visits.map(({ handler }, i) => [
      `visit${i}`,
      (draft, event) => {
        observed.push(JSON.stringify(draft));
        handler(draft, event);
      }
    ])
  );
  return {
    handlers,
    hooks: {
      afterEach(draft, event) {
        scenario.visits[Number(event.type.slice(5))]?.afterEach?.(draft, event);
      }
    }
  };
}

export function oracle(scenario, input) {
  const state = scenario.initial();
  const before = [];
  const after = [];
  const { handlers, hooks } = callbacks(scenario, before);
  for (const event of input.events) {
    handlers[event.type](state, event);
    hooks.afterEach(state, event);
    after.push(JSON.stringify(state));
  }
  return { state, before, after };
}

async function seed(adapter, db, scenario, mode) {
  const { legacy, core } = adapter;
  const { route } = mode;
  const initial = { _id: targetId, state: scenario.initial() };
  await db
    .collection('views')
    .insertOne(legacy ? { ...initial, v2Revision: 1, v2WriteId: randomUUID(), updatedAt: 'seed' } : { ...initial, revision: 1, incarnation: 'initial' });
  if (route !== 'join') return;
  const binding = { aggregateType: joined.aggregateType, aggregateId: joinedId };
  if (legacy) {
    const _id = [scope.projectionName, scope.projectionGeneration, binding.aggregateType, binding.aggregateId].join('\0');
    await db.collection('links').insertOne({ _id, targetDocId: targetId, v2Revision: 1 });
  } else {
    const _id = core.projectionGreenfieldMemberKey(scope, binding);
    await db.collection('engine').insertOne({ _id, kind: 'members', targetDocumentIds: [targetId] });
  }
}

function legacyTurn(adapter, mongo, db, scenario, mode, observed) {
  const {
    core,
    store: { MongoProjectionStore },
    executeProjectionDefinition,
    createProjectionLaneScheduler
  } = adapter;
  const { route, placement, history } = mode;
  const { handlers, hooks } = callbacks(scenario, observed);
  const builder = core
    .createProjection(scope.projectionName, scenario.initial)
    .from(direct, route === 'direct' ? handlers : {})
    .identity(() => targetId)
    .hooks(hooks);
  if (route === 'join') builder.join(joined, handlers);
  const definition = builder.deduplication({ strategy: placement }).buildCommitDefinition();
  const store = new MongoProjectionStore({
    collection: db.collection('views'),
    changeCollection: db.collection('changes'),
    mongoClient: mongo,
    dedupeCollection: db.collection('dedupe'),
    linkCollection: db.collection('links')
  });
  const process = (input) =>
    executeProjectionDefinition(
      {
        definition,
        store,
        generation: scope.projectionGeneration,
        lanes: createProjectionLaneScheduler(),
        maxConflictRetries: 0,
        ...(history && { projectionChanges: 'views' })
      },
      input
    );
  return { process, close: async () => {} };
}

function greenfieldTurn(adapter, mongo, db, scenario, mode, observed, full) {
  const { route, placement, history } = mode;
  const { handlers, hooks } = callbacks(scenario, observed);
  const { store, coordinator } = adapter.composeOwnedGreenfieldMongo(
    {
      client: mongo,
      database: db.databaseName,
      timeoutMS: 30_000,
      projections: [{ ...scope, viewCollection: 'views', directOnly: route === 'direct', ...(history && { changesCollection: 'changes' }) }]
    },
    [
      {
        generation: scope.projectionGeneration,
        ...(history && { projectionChanges: 'changes' }),
        definition: {
          name: scope.projectionName,
          initialState: scenario.initial,
          identity: () => targetId,
          deduplication: { strategy: placement },
          hooks,
          subscriptions: [],
          fromStream: { aggregate: direct, handlers: route === 'direct' ? handlers : {} },
          ...(route === 'join' && { joinStreams: [{ aggregate: joined, handlers }] })
        }
      }
    ]
  );
  if (full) {
    const commit = store.commitProjectionSourceCommit.bind(store);
    store.commitProjectionSourceCommit = (plan) => commit({ ...plan, views: plan.views.map((view) => ({ ...view })) });
  }
  return { ...coordinator, close: () => store.close() };
}

export async function fixture(adapter, mongo, db, scenario, mode, observed, full) {
  await seed(adapter, db, scenario, mode);
  return adapter.legacy ? legacyTurn(adapter, mongo, db, scenario, mode, observed) : greenfieldTurn(adapter, mongo, db, scenario, mode, observed, full);
}
