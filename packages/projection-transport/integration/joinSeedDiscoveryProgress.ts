import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isJoinSeedBinding } from '@redemeine/projection/seed-contract';
import { createProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import { turn } from './joinMembershipFixture';
import { evidence, fixtureRuntime, generation, type Backend, viewFixture } from './joinSeedFixture';

const Order = { aggregateType: 'Order' };

function fanout(count: number, readOne: Parameters<typeof viewFixture>[0]) {
  const { reader, definition } = viewFixture(readOne);
  const registration = definition.joinInitializers![0]!;
  const binding = registration.binding;
  assert(isJoinSeedBinding(binding));
  const ids = Array.from({ length: count }, (_, n) => `order-${String(n).padStart(2, '0')}`);
  const handlers: typeof definition.fromStream.handlers = {
    prepare(draft, _event, ctx) {
      ctx.unsubscribeFrom(Order, draft.effects[0]!);
      ctx.subscribeTo(binding, 'shared');
    },
    attach(draft, _event, ctx) {
      if (!draft.total) return;
      const id = draft.effects[0]!;
      ctx.subscribeTo(binding, id);
      ctx.subscribeTo(Order, `tag-${id}`);
    }
  };
  return { ids, reader, definition: { ...definition, identity: () => ids,
    initialState: (id: string) => ({ total: 0, effects: [id] }),
    fromStream: { ...definition.fromStream, handlers },
    joinInitializers: [{ ...registration, initialize(draft) { draft.total += 1; } }]
  } } satisfies { ids: string[]; reader: typeof reader; definition: typeof definition };
}

export async function seedDiscoveryProgress(backend: Backend, count: number, compatibility: boolean, overBytes = false) {
  const calls: string[] = [];
  const commit = turn(randomUUID(), 0, 'fanout', [['prepare'], ['attach']], 'Board');
  const fixture = fanout(count, async (id) => {
    calls.push(id);
    return { state: { booking: { total: 1, ...(overBytes ? { padding: 'x'.repeat(1_000_000) } : {}) } },
      provenance: evidence(id, 'projection', { kind: 'throughCommit', streamId: commit.streamId, commitSequence: 0 }) };
  });
  const runtime = fixtureRuntime(backend, fixture);
  const store = backend.store();
  let submissions = 0;
  const worker = createProjectionCommitCoordinator({ ...runtime.options,
    // Exercise both the default and zero conflicts, not just a larger retry setting.
    ...(compatibility ? { maxConflictRetries: 0 } : {}),
    store: { joinSeedCapability: store.joinSeedCapability, joinMembershipCapability: store.joinMembershipCapability,
      projectionChangesCapability: store.projectionChangesCapability,
      sourceCommitSnapshotCapability: compatibility ? undefined : store.sourceCommitSnapshotCapability,
      loadProjectionSourceCommitSnapshot: (req) => store.loadProjectionSourceCommitSnapshot(req),
      commitProjectionSourceCommit(req, snapshot) {
        submissions += 1;
        return store.commitProjectionSourceCommit(req, snapshot);
      }
    }
  });
  const result = await worker.process(commit);
  const exceeded = count >= 64 || overBytes;
  console.log(JSON.stringify({ scenario: 'seed-discovery-progress', compatibility, count, overBytes,
    calls: calls.length, distinct: new Set(calls).size, submissions, outcome: result }));
  assert.equal(result.status, exceeded ? 'terminal' : 'completed', JSON.stringify(result));
  if (result.status === 'terminal') assert.match(result.reason, overBytes ? /turn bytes exceed capacity/ : /read count exceeds capacity/);
  assert.deepEqual(calls, ['shared', ...fixture.ids].slice(0, overBytes ? 9 : 64));
  assert.equal(submissions, Number(!exceeded));
  const observation = await store.loadProjectionSourceCommitSnapshot({
    projectionName: 'boards', projectionGeneration: generation, joinMembership: 'set-v1', joinSeedVersion: 1,
    targetDocumentIds: fixture.ids, progressStrategy: 'own_record', sourceId: commit.streamId,
    links: ['shared', ...fixture.ids, ...fixture.ids.map((id) => `tag-${id}`)].map((aggregateId) => ({ aggregateType: 'Order', aggregateId })),
    changeIdentity: { collection: 'join-changes', sourceId: commit.streamId, commitId: commit.commitId, commitSequence: commit.commitSequence }
  });
  assert.equal(observation.ownRecordSequence, exceeded ? null : 0);
  assert.equal(observation.changeReceipt, exceeded ? 'missing' : 'committed');
  assert.equal(runtime.coverage.get(commit.streamId), exceeded ? undefined : 0);
  for (const [index, target] of observation.targets.entries()) {
    assert.equal(target.revision, exceeded ? null : 1);
    assert.deepEqual(target.state, exceeded ? null : { total: 2, effects: [fixture.ids[index]] });
  }
  const rows = observation.joinMemberships!;
  assert.deepEqual(rows[0]?.targetDocumentIds, exceeded ? [] : fixture.ids);
  assert.equal(rows[0]?.seeds?.length, exceeded ? undefined : count);
  assert(rows.every((row) => row.revision === (exceeded ? null : 1)));
  const history = await backend.history();
  assert.equal(history.length, Number(!exceeded));
  if (!exceeded) assert.equal(history[0]?.targets.length, count);
}
