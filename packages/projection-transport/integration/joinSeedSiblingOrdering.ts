import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ProjectionPersistedJoinMembershipError } from '@redemeine/projection-runtime-core';
import { bindJoinSeedReader } from '@redemeine/projection-worker-core';
import { createProjection, joinInitializer } from '../../projection/src';
import { orderId, turn } from './joinMembershipFixture';
import { evidence, fixtureRuntime, generation, OrderProjection, read, type Backend, type State } from './joinSeedFixture';

type Mode = 'success' | 'sibling-error' | 'hook-error' | 'optional-read-error';
const targets = ['A', 'B', 'C'];
const Board = { aggregateType: 'Board', pure: { eventProjectors: { warm: () => {} } } };
const Order = { aggregateType: 'Order', pure: { eventProjectors: {
  prepare: () => {}, attach: (_draft: unknown, _event: { payload: { mode: Mode } }) => {}, check: () => {}
} } };
const binding = joinInitializer(Order, { from: 'projection', projection: OrderProjection });

function siblingDefinition(trace: string[]) {
  return createProjection('boards', (id): State => ({ total: 0, effects: [id] }))
    .from(Board, { warm(_draft, _event, ctx) { ctx.subscribeTo(Order, orderId); } })
    .join(Order, {
      prepare(draft) { draft.effects.push('pre'); },
      attach(draft, event, ctx) {
        const [id] = draft.effects;
        const { mode } = event.payload;
        assert.deepEqual(draft.effects, [id, 'pre'], 'sibling draft includes previous event but no speculative edits');
        trace.push(`attach:${id}`);
        if (id === 'C') return;
        ctx.subscribeTo(binding, `private-${id}`);
        ctx.subscribeTo(binding, 'shared');
        if (id === 'B' && (mode === 'sibling-error' || mode === 'hook-error')) throw new Error('B handler failed');
        if (id === 'A') ctx.subscribeTo(Order, event.aggregateId);
        else ctx.unsubscribeFrom(Order, event.aggregateId);
        draft.effects.push('attach');
      },
      check(draft) {
        assert.deepEqual(draft.effects, ['A', 'pre', 'attach', 'hook:42']);
        draft.effects.push('check');
      }
    })
    .joinRight(Order, { prepare: () => targets, attach: () => targets })
    .onJoinInitialize(binding, (draft, seed, info) => {
      trace.push(`init:${draft.effects[0]}:${info.provenance.aggregateId}`);
      draft.total = seed.booking.total;
    })
    .hooks({ afterEach(draft, event) {
      if (event.type !== 'attach') return;
      const id = draft.effects[0];
      trace.push(`hook:${id}:${draft.total}`);
      if (id !== 'C') assert.equal(draft.total, 42);
      if (id === 'A' && (event.payload.mode === 'hook-error' || event.payload.mode === 'optional-read-error')) throw new Error('A hook failed');
      draft.effects.push(`hook:${draft.total}`);
    } })
    .deduplication({ strategy: 'own_record' })
    .buildCommitDefinition();
}

function siblingRuntime(backend: Backend, compatibility: boolean, mode: Mode, source: string) {
  const trace: string[] = [];
  const requested: string[][] = [];
  const counts = { submissions: 0, rejectedReads: 0 };
  const runtime = fixtureRuntime(backend, { definition: siblingDefinition(trace),
    reader: bindJoinSeedReader(binding, { seedGeneration: 'producer-g1', policy: 'proven', async readOne(id) {
      trace.push(`read:${id}`);
      return { state: { booking: { total: 42 } },
        provenance: evidence(id, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 0 }) };
    } })
  });
  const store = backend.store();
  const worker = runtime.start({
    sourceCommitSnapshotCapability: compatibility ? undefined : store.sourceCommitSnapshotCapability,
    joinSeedCapability: store.joinSeedCapability, joinMembershipCapability: store.joinMembershipCapability,
    projectionChangesCapability: store.projectionChangesCapability,
    loadProjectionSourceCommitSnapshot(req) {
      const keys = req.links.map((link) => link.aggregateId);
      requested.push(keys);
      if (mode === 'optional-read-error' && keys.includes('private-B')) {
        counts.rejectedReads += 1;
        throw new ProjectionPersistedJoinMembershipError('invalid optional membership');
      }
      return store.loadProjectionSourceCommitSnapshot(req);
    },
    commitProjectionSourceCommit(req, snapshot) {
      counts.submissions += 1;
      return store.commitProjectionSourceCommit(req, snapshot);
    }
  });
  return { worker, requested, trace, counts };
}

export async function seedSiblingOrdering(backend: Backend, compatibility: boolean, mode: Mode) {
  const source = randomUUID();
  const { worker, requested, trace, counts } = siblingRuntime(backend, compatibility, mode, source);
  assert.equal((await worker.process(turn(randomUUID(), 0, 'B', [['warm']], 'Board'))).status, 'completed');
  counts.submissions = 0;
  const outcome = await worker.process(turn(source, 0, orderId, [['prepare'], ['attach', { mode }], ['check']]));
  const beforeRead = trace.slice(0, trace.indexOf('read:private-A'));
  assert(beforeRead.includes('attach:B'));
  assert(beforeRead.every((step) => step.startsWith('attach:')));
  const observed = await read(backend, source, ...targets);
  if (mode === 'success') {
    assert.equal(outcome.status, 'completed', JSON.stringify(outcome));
    assert.equal(counts.submissions, 1);
    assert(requested.some((keys) => ['private-A', 'private-B', 'shared'].every((key) => keys.includes(key))));
    assert.deepEqual(trace.filter((step) => step.startsWith('read:')), ['read:private-A', 'read:shared', 'read:private-B']);
    assert.deepEqual(observed.row.targetDocumentIds, ['A']);
    assert.deepEqual(observed.states, [
      { total: 42, effects: ['A', 'pre', 'attach', 'hook:42', 'check'] },
      { total: 42, effects: ['B', 'pre', 'attach', 'hook:42'] },
      { total: 0, effects: ['C', 'pre', 'hook:0'] }
    ]);
    assert.equal(observed.progress, 0);
    assert.equal((await backend.history()).length, 2);
    const shared = await backend.store().loadProjectionSourceCommitSnapshot({
      projectionName: 'boards', projectionGeneration: generation, joinMembership: 'set-v1', joinSeedVersion: 1,
      progressStrategy: 'own_record', sourceId: source, targetDocumentIds: [],
      links: [{ aggregateType: 'Order', aggregateId: 'shared' }]
    });
    assert.deepEqual(shared.joinMemberships?.[0]?.targetDocumentIds, ['A', 'B']);
    assert.deepEqual(shared.joinMemberships?.[0]?.seeds?.map((edge) => edge.targetDocumentId), ['A', 'B']);
    return;
  }
  assert.equal(outcome.status, 'terminal');
  assert.equal(outcome.reason, mode === 'sibling-error' ? 'B handler failed' : 'A hook failed');
  assert.equal(counts.submissions, 0);
  if (mode === 'optional-read-error') assert.equal(counts.rejectedReads, 1);
  else {
    assert(!beforeRead.includes('attach:C'), 'speculation must stop after the failed sibling');
    assert(requested.every((keys) => !keys.includes('private-B')), 'a failed speculative handler must not contribute keys');
  }
  if (mode === 'sibling-error') assert(trace.lastIndexOf('attach:B') > trace.lastIndexOf('hook:A:42'));
  assert(!trace.some((step) => step.startsWith('hook:B')));
  assert.deepEqual(observed.row.targetDocumentIds, ['B']);
  assert.deepEqual(observed.states, [null, { total: 0, effects: ['B'] }, null]);
  assert.equal(observed.progress, null);
  assert.equal((await backend.history()).length, 1);
}
