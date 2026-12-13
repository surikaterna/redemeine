import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createProjection } from '@redemeine/projection';
import { JOIN_MEMBERSHIP_FENCE_CAPACITY, type ProjectionSourceCommitStorePort } from '@redemeine/projection-runtime-core';
import type { CommandStartedEvent } from 'mongodb';
import { fenceRequest, seedIds } from './joinFenceWriteBudget';
import { coordinator, fixtureCoverage, fixtureOptions, fixtureRecording, snapshot, type State, turn } from './joinMembershipFixture';
import { completed } from './joinMembershipScenarios';

type Store = ProjectionSourceCommitStorePort<State>;
type Scenario = 'fresh' | 'cancel' | 'winner-after-missing' | 'none';
const order = { aggregateType: 'Order', pure: { eventProjectors: { ordinary() {} } } };
const board = { aggregateType: 'Board', pure: { eventProjectors: { attach(_state: unknown, _e: { payload: { cancel: boolean } }) {} } } };
const key = 'shared';
const initial = Array.from({ length: 16 }, () => seedIds);
const links = Array.from({ length: 17 }, (_, index) => ({ aggregateType: 'Order', aggregateId: `${key}-${index}` }));

function optionsFor(store: Store, none: boolean) {
  const strategy = none ? { strategy: 'none', reason: 'fence-capacity fixture', duplicateEffects: 'acknowledged' } as const
    : { strategy: 'own_record' } as const;
  const definition = createProjection('boards', (id): State => ({ id, visits: [] })).from(board, {
    attach(draft, event, ctx) {
      for (const source of links.slice(0, -1)) ctx.unsubscribeFrom(order, source.aggregateId);
      ctx.subscribeTo(order, links.at(-1)!.aggregateId);
      if (event.payload.cancel) ctx.unsubscribeFrom(order, links.at(-1)!.aggregateId);
      draft.visits.push('attached');
    }
  }).join(order, { ordinary() {} }).joinRight(order, {}).deduplication(strategy).build();
  const options = fixtureOptions(store, [], strategy);
  return { ...options, definitions: [{ ...options.definitions[0]!, definition }] };
}

function observe(store: Store, prepared: boolean, intervene: () => Promise<void>, commands?: CommandStartedEvent[]) {
  const counts = { attempts: 0, rejected: 0, receiptReads: 0 };
  const port: Store = {
    joinMembershipCapability: store.joinMembershipCapability, projectionChangesCapability: store.projectionChangesCapability,
    ...(prepared ? { sourceCommitSnapshotCapability: store.sourceCommitSnapshotCapability } : {}),
    async loadProjectionSourceCommitSnapshot(request) {
      const result = await store.loadProjectionSourceCommitSnapshot(request);
      if (request.changeIdentity && !request.joinMembership && ++counts.receiptReads === 1) {
        assert.equal(result.changeReceipt, 'missing');
        await intervene();
      }
      return result;
    },
    async commitProjectionSourceCommit(request, observed) {
      counts.attempts += 1;
      const before = commands?.length;
      const result = await store.commitProjectionSourceCommit(request, observed);
      if (result.status === 'rejected' && result.reason === JOIN_MEMBERSHIP_FENCE_CAPACITY) {
        ++counts.rejected;
        assert.equal(commands?.length, before, 'Reject before Mongo read/writes or transactions.');
      }
      return result;
    }
  };
  return { port, counts };
}

export async function runFenceCapacityRace(store: Store, prepared: boolean, scenario: Scenario, commands?: CommandStartedEvent[]) {
  assert.equal((await applyFixtureTurn(store, fenceRequest(initial, key))).status, 'committed');
  const input = turn(randomUUID(), 0, 'new', [['attach', { cancel: scenario === 'cancel' }]], 'Board');
  const won = scenario === 'winner-after-missing';
  const { port, counts } = observe(store, prepared, async () => {
    if (!won) return;
    const remove = fenceRequest([seedIds.slice(1)], key);
    assert.equal((await applyFixtureTurn(store, { ...remove, joinMembershipFences: [
      { ...remove.joinMembershipFences![0]!, expectedRevision: 1 }
    ] })).status, 'committed');
    await completed(coordinator(optionsFor(store, false)), input);
  }, commands);
  const options = optionsFor(port, scenario === 'none');
  const outcome = await coordinator(options).process(input);
  const applied = won || scenario === 'cancel';
  assert.equal(outcome.status, applied ? 'completed' : 'terminal', JSON.stringify(outcome));
  assert.equal(outcome.definitions[0]?.outcome.status, won ? 'deduplicated' : applied ? 'committed' : 'terminal');
  assert.deepEqual(counts, { attempts: scenario === 'fresh' ? 2 : 1, rejected: scenario === 'cancel' ? 0 : scenario === 'fresh' ? 2 : 1,
    receiptReads: scenario === 'fresh' ? 2 : won ? 1 : 0 });
  assert.equal(await fixtureCoverage(options, input), applied ? 0 : null);
  const state = await snapshot(store, input.streamId, ['new'], links);
  assert.equal(state.ownRecordSequence, applied ? 0 : null);
  assert.deepEqual(state.targets[0]?.state?.visits, applied ? ['attached'] : undefined);
  assert.deepEqual(state.joinMemberships?.map((row) => row.targetDocumentIds),
    [won ? seedIds.slice(1) : seedIds, ...initial.slice(1), won ? ['new'] : []]);
  console.log(JSON.stringify({ scenario: `fence-capacity-${scenario}`, prepared, ...counts }));
}

export async function runFenceRereadRace(store: Store, prepared: boolean, recording: boolean, commands?: CommandStartedEvent[]) {
  const seed = fenceRequest([...initial, []], key);
  assert.equal((await applyFixtureTurn(store, seed)).status, 'committed');
  const options = optionsFor(store, false);
  const definition = createProjection('boards', (id): State => ({ id, visits: ['old'] })).from(board, {
    attach(draft, event, ctx) {
      if (event.payload.cancel) { draft.visits = ['new']; return; }
      if (draft.visits[0] === 'old') for (const { aggregateId } of links) ctx.unsubscribeFrom(order, aggregateId);
      else ctx.unsubscribeFrom(order, 'replacement');
      draft.visits.push('done');
    }
  }).join(order, { ordinary() {} }).joinRight(order, {}).deduplication({ strategy: 'own_record' }).build();
  const configured = fixtureRecording({ ...options, definitions: [{ ...options.definitions[0]!, definition }] }, recording);
  const input = turn(randomUUID(), 0, 'A', [['attach', { cancel: false }]], 'Board');
  const rival = turn(randomUUID(), 0, 'A', [['attach', { cancel: true }]], 'Board');
  const grow = fenceRequest([['extra']], key);
  const { port, conflicts } = watchReread(store, prepared, async () => {
    // Grow one old fence by one occurrence and move the board off the entire old group.
    assert.equal((await applyFixtureTurn(store, { ...grow, joinMembershipFences: [
      { ...seed.joinMembershipFences!.at(-1)!, expectedRevision: 1, targetDocumentIds: ['extra'] }
    ] })).status, 'committed');
    await completed(coordinator(configured), rival);
    if (commands) commands.length = 0;
  }, commands);
  const runtimeOptions = { ...configured, store: port };
  const outcome = await completed(coordinator(runtimeOptions), input);
  assert.equal(outcome.definitions[0]?.outcome.status, 'committed', 'The rival receipt must not deduplicate this turn.');
  assert.equal(conflicts.length, 1);
  if (commands && !prepared) assert.match(conflicts[0]!, /routing exceeds capacity/);
  assert.equal(await fixtureCoverage(runtimeOptions, input), 0);
  const after = await snapshot(store, input.streamId, ['A'], [{ aggregateType: 'Order', aggregateId: 'replacement' }]);
  assert.deepEqual(after.targets[0]?.state?.visits, ['new', 'done']);
  assert.equal(after.ownRecordSequence, 0);
  assert.equal(after.joinMemberships?.[0]?.revision, 1);
  await assert.rejects(snapshot(store, input.streamId, [], links), /routing exceeds capacity/);
  assert.equal(await rereadReceipt(store, input), recording ? 'committed' : 'missing');
  await expectGenuineRereadCapacity(runtimeOptions);
  console.log(JSON.stringify({ scenario: 'fence-reread-capacity', backend: commands ? 'mongo' : 'memory',
    prepared, recording, conflict: conflicts[0], genuineOverByOne: 'terminal' }));
}

async function expectGenuineRereadCapacity(options: ReturnType<typeof fixtureOptions>) {
  // A different board still uses the genuinely over-budget group (16,384 + 1 saved occurrences).
  const input = turn(randomUUID(), 0, 'B', [['attach', { cancel: false }]], 'Board');
  const outcome = await coordinator(options).process(input);
  assert(outcome.status === 'terminal', JSON.stringify(outcome));
  assert.match(outcome.reason, /routing exceeds capacity/);
  assert.equal(await fixtureCoverage(options, input), null);
  const after = await snapshot(options.store, input.streamId, ['B'], []);
  assert.equal(after.targets[0]?.revision, null);
  assert.equal(after.ownRecordSequence, null);
  assert.equal(await rereadReceipt(options.store, input), 'missing');
}

async function rereadReceipt(store: Store, input: ReturnType<typeof turn>) {
  const receipt = await store.loadProjectionSourceCommitSnapshot({ projectionName: 'boards', projectionGeneration: 'set-generation',
    targetDocumentIds: [], links: [], progressStrategy: 'none',
    changeIdentity: { sourceId: input.streamId, commitId: input.commitId, commitSequence: input.commitSequence, collection: 'join-changes' } });
  return receipt.changeReceipt;
}

function watchReread(store: Store, prepared: boolean, interfere: () => Promise<void>, commands?: CommandStartedEvent[]) {
  const conflicts: string[] = [];
  let first = true;
  const port: Store = {
    joinMembershipCapability: store.joinMembershipCapability, projectionChangesCapability: store.projectionChangesCapability,
    ...(prepared ? { sourceCommitSnapshotCapability: store.sourceCommitSnapshotCapability } : {}),
    loadProjectionSourceCommitSnapshot: store.loadProjectionSourceCommitSnapshot.bind(store),
    async commitProjectionSourceCommit(request, observed) {
      if (!first) {
        assert.deepEqual(request.joinMembershipFences?.map(({ aggregateId }) => aggregateId), ['replacement']);
        return store.commitProjectionSourceCommit(request, observed);
      }
      first = false;
      assert.equal(request.joinMembershipFences?.length, links.length);
      await interfere();
      const rejected = await store.commitProjectionSourceCommit(request, observed);
      assert(rejected.status === 'rejected' && rejected.category === 'conflict' && rejected.retryable, JSON.stringify(rejected));
      conflicts.push(rejected.reason);
      if (commands && !prepared) {
        const receiptReads = commands.filter(({ command }) => command.find === 'changes');
        assert.equal(receiptReads.length, request.additionalWrites ? 1 : 0);
      }
      return rejected;
    }
  };
  return { port, conflicts };
}
import { applyFixtureTurn } from './witnessFixtureTurn';
