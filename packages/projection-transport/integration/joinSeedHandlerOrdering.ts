import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createProjection, joinInitializer } from '../../projection/src';
import { bindJoinSeedReader } from '@redemeine/projection-worker-core';
import { orderId, turn } from './joinMembershipFixture';
import { evidence, fixtureRuntime, OrderProjection, read, type Backend, type State } from './joinSeedFixture';

type Mode = 'active' | 'cancel' | 'throw' | 'multiple' | 'forward-first' | 'reordered';
const Board = {
  aggregateType: 'Board',
  pure: {
    eventProjectors: {
      attach: (_draft: unknown, _event: { payload: { mode: Mode } }) => {},
      check: () => {}
    }
  }
};
const Order = { aggregateType: 'Order', pure: { eventProjectors: { delta: () => {} } } };
const binding = joinInitializer(Order, { from: 'projection', projection: OrderProjection });
const secondOrder = 'second-order';

function fixture(initializations: string[]) {
  return createProjection('boards', (): State => ({ total: 0, effects: [] }))
    .from(Board, {
      attach(draft, { payload: { mode } }, ctx) {
        draft.effects.push('attach');
        if (mode === 'forward-first') ctx.subscribeTo(Order, orderId);
        ctx.subscribeTo(binding, orderId);
        if (mode === 'reordered') ctx.unsubscribeFrom(Order, orderId);
        ctx.subscribeTo(binding, secondOrder);
        if (mode === 'reordered') ctx.subscribeTo(binding, orderId);
        else if (mode !== 'multiple') ctx.unsubscribeFrom(Order, secondOrder);
        if (mode === 'cancel') ctx.unsubscribeFrom(Order, orderId);
        if (mode === 'throw') throw new Error('attaching handler failed');
      },
      check(draft) {
        draft.effects.push(`next:${draft.total}`);
      }
    })
    .join(Order, {})
    .onJoinInitialize(binding, (draft, seed, info) => {
      initializations.push(info.provenance.aggregateId);
      assert.deepEqual(draft.effects.slice(-1), ['attach']);
      const { mode } = info.event.payload;
      draft.total = mode === 'reordered' ? draft.total * 10 + seed.booking.total : seed.booking.total;
    })
    .hooks({
      afterEach(draft, event) {
        if (event.type !== 'attach') return;
        const { mode } = event.payload;
        const expected = mode === 'cancel' || mode === 'forward-first' ? 0 : 42;
        assert.equal(draft.total, expected, 'afterEach must observe the initialized draft');
        draft.effects.push(`hook:${draft.total}`);
      }
    })
    .deduplication({ strategy: 'own_record' })
    .buildCommitDefinition();
}

export async function seedHandlerOrdering(backend: Backend, compatibility: boolean, mode: Mode) {
  const source = randomUUID();
  const providerCalls: string[] = [];
  const initializations: string[] = [];
  const discovered: string[] = [];
  const definition = fixture(initializations);
  const reader = bindJoinSeedReader(binding, {
    seedGeneration: 'producer-g1',
    policy: 'proven',
    async readOne(id) {
      providerCalls.push(id);
      return {
        state: { booking: { total: mode === 'reordered' ? (id === orderId ? 4 : 2) : 42 } },
        provenance: evidence(id, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 0 })
      };
    }
  });
  const runtime = fixtureRuntime(backend, { definition, reader });
  const store = backend.store();
  let submissions = 0;
  const worker = runtime.start({
    sourceCommitSnapshotCapability: compatibility ? undefined : store.sourceCommitSnapshotCapability,
    joinSeedCapability: store.joinSeedCapability,
    joinMembershipCapability: store.joinMembershipCapability,
    projectionChangesCapability: store.projectionChangesCapability,
    loadProjectionSourceCommitSnapshot(req) {
      discovered.push(...req.links.map(({ aggregateId }) => aggregateId));
      return store.loadProjectionSourceCommitSnapshot(req);
    },
    commitProjectionSourceCommit(req, snapshot) {
      submissions++;
      return store.commitProjectionSourceCommit(req, snapshot);
    }
  });
  const outcome = await worker.process(turn(source, 0, 'A', [['attach', { mode }], ['check']], 'Board'));
  if (mode === 'throw') {
    assert.equal(outcome.status, 'terminal');
    assert.equal(outcome.reason, 'attaching handler failed');
    assert.deepEqual([submissions, providerCalls, discovered], [0, [], []]);
    return;
  }
  const multiple = mode === 'multiple' || mode === 'reordered';
  const seeded = mode === 'active' || multiple;
  const expectedCalls = multiple ? [orderId, secondOrder] : seeded ? [orderId] : [];
  const total = seeded ? 42 : 0;
  const effects = ['attach', `hook:${total}`, `next:${total}`];
  assert.equal(outcome.status, 'completed', JSON.stringify(outcome));
  assert.equal(submissions, 1);
  assert.deepEqual(providerCalls, expectedCalls);
  assert.deepEqual(initializations, expectedCalls);
  const stored = await read(backend, source, 'A');
  assert.deepEqual(stored.states, [{ total, effects }]);
  assert.deepEqual(stored.row.targetDocumentIds, mode === 'cancel' ? [] : ['A']);
  assert.equal(stored.row.seeds?.length ?? 0, Number(seeded));
  if (mode === 'reordered') {
    const records = await backend.history();
    const record = records.find(({ sourceId }) => sourceId === source);
    assert(record?.kind === 'projection_changes');
    assert.deepEqual(
      record.targets[0]?.transitions[0]?.joinSeeds?.map((proof) => proof.aggregateId),
      expectedCalls
    );
  }
  if (mode !== 'active') return;
  const repeat = await worker.process(turn(source, 1, 'A', [['attach', { mode }], ['check']], 'Board'));
  assert.equal(repeat.status, 'completed', JSON.stringify(repeat));
  assert.equal(submissions, 2);
  assert.deepEqual(providerCalls, [orderId]);
  assert.deepEqual(initializations, [orderId]);
  assert.deepEqual((await read(backend, source, 'A')).states, [{ total, effects: [...effects, ...effects] }]);
}
