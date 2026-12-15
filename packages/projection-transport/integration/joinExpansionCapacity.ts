import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  createProjection,
  type ProjectionContext
} from '@redemeine/projection';
import {
  JoinTurnBudget,
  joinMembershipKey,
  type ProjectionSourceCommitStorePort
} from '@redemeine/projection-runtime-core';
import { coordinator, fixtureCoverage, fixtureOptions, fixtureRecording, snapshot, strategy, type State, turn } from './joinMembershipFixture';
import { completed } from './joinMembershipScenarios';

type Store = ProjectionSourceCommitStorePort<State>;
type Scenario = 'fresh' | 'stale-to-fit' | 'genuine-limit' | 'winner' | 'churn';
type Limit = 'keys' | 'results';
const group = (prefix: string, long: boolean) => Array.from({ length: 5 }, (_, index) =>
  `${prefix}${index}${long ? 'x'.repeat(900_000) : ''}`);
const longKeys = { old: group('old', true), next: group('new', true), last: group('last', true) };
const shortKeys = { old: group('old', false), next: group('new', false), last: group('last', false) };
const staticKey = `static${'x'.repeat(4_500_000)}`;
const member = `member${'x'.repeat(900_000)}`;
const board = { aggregateType: 'Board', pure: { eventProjectors: {
  update(_draft: unknown, _event: { payload: { value: string } }) {},
  route() {}
} } };
const order = { aggregateType: 'Order', pure: { eventProjectors: { ordinary() {} } } };

function optionsFor(store: Store, recording: boolean, keys: typeof shortKeys, includeOld: boolean) {
  const options = fixtureOptions(store);
  const route = (draft: State, _event: unknown, ctx: ProjectionContext) => {
    const routed = draft.visits[0] === 'old' ? keys.old : draft.visits[0] === 'new' ? keys.next
      : includeOld ? [...keys.last, ...keys.old] : keys.last;
    for (const key of routed) ctx.unsubscribeFrom(order, key);
    draft.visits.push('done');
  };
  const definition = createProjection('boards', (id): State => ({ id, visits: [] })).from(board, {
    update(draft, event) { draft.visits = [event.payload.value]; },
    route
  }).join(order, { ordinary: route }).joinRight(order, { ordinary: () => 'A' }).deduplication(strategy).build();
  return fixtureRecording({ ...options, definitions: [{ ...options.definitions[0]!, definition }] }, recording);
}

function observeStore(store: Store, compatibility: boolean, keys: typeof shortKeys,
  beforeWrite: (write: number) => Promise<void>, afterConflict: () => Promise<void>) {
  const counts = { receipts: 0, writes: 0, conflicts: 0 };
  const loads: string[][] = [];
  const port: Store = {
    joinMembershipCapability: store.joinMembershipCapability, projectionChangesCapability: store.projectionChangesCapability,
    ...(compatibility ? {} : { sourceCommitSnapshotCapability: store.sourceCommitSnapshotCapability }),
    async loadProjectionSourceCommitSnapshot(request) {
      if (request.changeIdentity && request.progressStrategy === 'none') ++counts.receipts;
      const budget = new JoinTurnBudget();
      for (const { aggregateType, aggregateId } of request.links) budget.add(joinMembershipKey(aggregateType, aggregateId));
      loads.push(Object.entries(keys).filter(([, ids]) => request.links.some(({ aggregateId }) => ids.includes(aggregateId)))
        .map(([name]) => name));
      return store.loadProjectionSourceCommitSnapshot(request);
    },
    async commitProjectionSourceCommit(request, observed) {
      await beforeWrite(++counts.writes);
      const result = await store.commitProjectionSourceCommit(request, observed);
      if (result.status === 'rejected' && result.category === 'conflict' && ++counts.conflicts === 1) await afterConflict();
      return result;
    }
  };
  return { port, counts, loads };
}

async function provisionMembers(store: Store, keys: readonly string[]) {
  const commit = turn(randomUUID(), 0, 'A', [['route']], 'Board');
  const result = await applyFixtureTurn(store, { version: 1, mode: 'atomic-all', projectionName: 'boards',
    projectionGeneration: 'set-generation', commit, finalDocuments: [], stagedLinks: [],
    progress: { strategy: 'own_record', source: { sourceId: commit.streamId, expectedSequence: null, finalSequence: 0 } },
    joinMembershipFences: keys.map((aggregateId) => ({ aggregateType: 'Order', aggregateId, expectedRevision: null, targetDocumentIds: [member] })) });
  assert.equal(result.status, 'committed');
}

async function runExpansionCapacity(store: Store, compatibility: boolean, recording: boolean, scenario: Scenario, backend: string, limit: Limit) {
  const source = randomUUID();
  const fresh = scenario === 'fresh';
  const genuine = scenario === 'genuine-limit';
  const winner = scenario === 'winner';
  const churn = scenario === 'churn';
  const keys = limit === 'keys' ? longKeys : shortKeys;
  const resultLimit = limit === 'results';
  const input = genuine && !resultLimit ? turn(source, 0, staticKey, [['ordinary']]) : turn(source, 0, 'A', [['route']], 'Board');
  if (resultLimit) for (const group of Object.values(keys)) await provisionMembers(store, group);
  const writerOptions = optionsFor(store, recording, keys, genuine && resultLimit);
  const writer = coordinator(writerOptions);
  const update = (value: string) => completed(writer, turn(randomUUID(), 0, 'A', [['update', { value }]], 'Board'));
  await update(fresh || genuine ? 'last' : 'old');
  const { port, counts, loads } = observeStore(store, compatibility, keys, async (write) => {
    if (fresh || genuine) return;
    if (write === 1) await update(winner ? 'last' : 'new');
    if (write === 2) await update('last');
    if (churn && write === 3) await update('old');
  }, async () => { if (winner) await completed(writer, input); });
  const options = optionsFor(port, recording, keys, genuine && resultLimit);
  const result = await coordinator({ ...options, maxConflictRetries: 2 }).process(input);
  const applied = !genuine && !churn;
  assert.equal(result.status, genuine ? 'terminal' : churn ? 'retryable' : 'completed', JSON.stringify(result));
  if (result.status === 'terminal') assert.match(result.reason, /routing exceeds capacity/);
  assert.equal(result.definitions[0]?.outcome.status, genuine ? 'terminal' : churn ? 'conflict' : winner ? 'deduplicated' : 'committed');
  assert.equal(await fixtureCoverage(options, input), applied ? 0 : null);
  assert.deepEqual(counts, { receipts: recording && genuine ? 2 : 0,
    writes: genuine ? 0 : fresh || winner ? 1 : 3, conflicts: fresh || genuine ? 0 : winner ? 1 : churn ? 3 : 2 });
  if (!genuine) assert.deepEqual(loads.filter((keys) => keys.length), fresh ? [['last']] : winner ? [['old']] : [['old'], ['next'], ['last']]);
  const observed = await snapshot(store, source, ['A'], []);
  assert.deepEqual(Array.from(observed.targets[0]?.state?.visits ?? []), applied ? ['last', 'done'] : [churn ? 'old' : 'last']);
  assert.equal(observed.ownRecordSequence, applied ? 0 : null);
  for (const group of Object.values(keys)) {
    const rows = await snapshot(store, source, [], group.map((aggregateId) => ({ aggregateType: 'Order', aggregateId })));
    const written = group === keys.last && applied;
    assert(rows.joinMemberships?.every(({ revision, targetDocumentIds }) =>
      revision === (resultLimit ? written ? 2 : 1 : written ? 1 : null)
      && targetDocumentIds.length === (resultLimit ? 1 : 0) && (!resultLimit || targetDocumentIds[0] === member)));
  }
  if (genuine && !resultLimit) assert.equal((await snapshot(store, source, [], [{ aggregateType: 'Order', aggregateId: staticKey }]))
    .joinMemberships?.[0]?.revision, null);
  if (recording) {
    const proof = await store.loadProjectionSourceCommitSnapshot({ projectionName: 'boards', projectionGeneration: 'set-generation',
      targetDocumentIds: [], links: [], progressStrategy: 'none',
      changeIdentity: { sourceId: source, commitId: input.commitId, commitSequence: 0, collection: 'join-changes' } });
    assert.equal(proof.changeReceipt, applied ? 'committed' : 'missing');
  }
  console.log(JSON.stringify({ scenario: `expansion-${scenario}`, backend, limit, compatibility, recording, ...counts, status: result.status }));
}

export async function runExpansionCapacityMatrix(makeStore: () => Store, backend: 'memory' | 'mongo') {
  for (const limit of ['keys', 'results'] as const) {
    for (const compatibility of [false, true]) {
      for (const recording of [false, true]) {
        for (const scenario of ['fresh', 'stale-to-fit', 'genuine-limit'] as const) {
          await runExpansionCapacity(makeStore(), compatibility, recording, scenario, backend, limit);
        }
      }
      await runExpansionCapacity(makeStore(), compatibility, true, 'winner', backend, limit);
      if (limit === 'keys') await runExpansionCapacity(makeStore(), compatibility, true, 'churn', backend, limit);
    }
  }
}
import { applyFixtureTurn } from './witnessFixtureTurn';
