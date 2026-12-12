import { describe, expect, jest, test } from '@jest/globals';
import type { ProjectionSourceOrderPort } from '@redemeine/projection-runtime-core';
import { createProjectionCommitCoordinator, type ProjectionCommitCoordinatorInput } from '@redemeine/projection-worker-core';
import { createInMemoryJoinedSourceCommitStore, InMemoryProjectionStore } from '../../projection-runtime-store-inmemory/src';
import { assertMultiDefinitionState, firstScope, fixtureBindings, multiDefinitionFixture, secondScope } from '../integration/multiDefinitionFixture';
import type { State } from '../integration/joinSeedFixture';
import { decodeTapewormProjectionCommit } from '../src';

function setup(mixed: boolean) {
  const queueBindingId = 'multiple-definitions';
  const fixture = multiDefinitionFixture(queueBindingId, mixed);
  const left = createInMemoryJoinedSourceCommitStore<State>(firstScope);
  const direct = new InMemoryProjectionStore<State>();
  const second = createInMemoryJoinedSourceCommitStore<State>(secondScope);
  const first = mixed ? direct : left.store;
  const storeBindings = fixtureBindings(first, second.store);
  let coverage: number | null = null;
  const sourceOrder: ProjectionSourceOrderPort = {
    admitForDispatch: jest.fn<ProjectionSourceOrderPort['admitForDispatch']>(async (commit, queueId, boundDispatchProof) => ({
      dispatch: true as const, startAnchor: 0, boundDispatchProof, strategyScope: fixture.strategyScope,
      coverage: { queueBindingId: queueId, sourceId: commit.streamId, sequence: coverage }
    })),
    advanceCoverage: jest.fn<ProjectionSourceOrderPort['advanceCoverage']>(async ({ queueBindingId, sourceId, sequence }) => {
      coverage = sequence;
      return { queueBindingId, sourceId, sequence };
    })
  };
  const config = { queueBindingId, ...fixture, maxCommits: 4, maxBytes: 100_000, sourceOrder,
    rangeReader: { capability: { completeCommitBoundaries: true as const, unslicedCommitEvents: true as const },
      async readCompleteRange(): Promise<never> { throw new Error('Unexpected gap.'); } } };
  const wire = fixture.makeWire(0);
  const commit = decodeTapewormProjectionCommit(wire, wire.id);
  if (commit.status !== 'valid') throw new Error(commit.reason);
  return { ...fixture, config, storeBindings, first, second, left, direct, sourceOrder,
    readFirstHistory: mixed ? () => direct.getProjectionChanges() : left.readChanges, input: commit.commit };
}

describe.each([false, true])('multi-definition store bindings (mixed=%s)', (mixed) => {
  test('a failed second definition never advances coverage; retry does not repeat the committed prefix', async () => {
    const f = setup(mixed);
    const coordinator = createProjectionCommitCoordinator({ ...f.config, storeBindings: f.storeBindings });
    f.storeBindings.reverse().pop(); // The resolved registry must not consult inputs again.
    const pending = await coordinator.process(f.input);
    expect(pending).toMatchObject({ status: 'retryable', reason: expect.stringMatching(/Join seed is not available/), processedSequences: [],
      definitions: [{ outcome: { status: 'committed' } }, { outcome: { status: 'transient' } }] });
    expect(f.sourceOrder.advanceCoverage).not.toHaveBeenCalled();
    expect(f.readFirstHistory()).toHaveLength(1);
    expect(f.second.readChanges()).toHaveLength(0);
    await assertMultiDefinitionState(f, [f.first, f.second.store], mixed, 0, false);
    f.allowSeed();
    expect(await coordinator.process(f.input)).toMatchObject({ status: 'completed', processedSequences: [0],
      definitions: [{ outcome: { status: 'deduplicated' } }, { outcome: { status: 'committed' } }] });
    expect(f.sourceOrder.advanceCoverage).toHaveBeenCalledTimes(1);
    expect(await coordinator.processPolled(f.input)).toMatchObject({ status: 'completed',
      definitions: [{ outcome: { status: 'deduplicated' } }, { outcome: { status: 'deduplicated' } }] });
    expect(f.counts()).toEqual({ firstCalls: 1, seedReads: 2 });
    expect(f.readFirstHistory()).toHaveLength(1);
    expect(f.second.readChanges()).toHaveLength(1);
    await assertMultiDefinitionState(f, [f.first, f.second.store], mixed, 0, true);
  });
});

test('invalid bindings fail at registration, not after source admission or a prefix write', () => {
  const f = setup(false);
  const [second, first] = f.storeBindings;
  const create = (wiring: object) => createProjectionCommitCoordinator({ ...f.config, ...wiring } as ProjectionCommitCoordinatorInput<State>);
  for (const [wiring, reason] of [
    [{ store: f.first }, /per-definition/],
    [{}, /cover every/],
    [{ storeBindings: [first] }, /cover every/],
    [{ storeBindings: [second, second] }, /Duplicate/],
    [{ storeBindings: [second, { ...first, store: second!.store }] }, /Duplicate/],
    [{ storeBindings: [second, { ...first, projectionGeneration: 'other' }] }, /Missing projection store binding/],
    [{ storeBindings: [{ ...second, store: f.first }, { ...first, store: f.second.store }] }, /scope mismatch/],
    [{ storeBindings: [second, { ...first, store: {} }] }, /Invalid projection source commit store port/],
    [{ storeBindings: [second, { ...first, store: f.direct }] }, /scope mismatch/],
    [{ storeBindings: [{ ...second, store: createInMemoryJoinedSourceCommitStore<State>({
      projectionName: secondScope.projectionName, projectionGeneration: secondScope.projectionGeneration
    }).store }, first] }, /scope mismatch/],
    [{ storeBindings: [second, { ...first, store: { ...f.left.store, projectionChangesCapability: undefined } }] }, /atomic projection_changes/],
    [{ storeBindings: f.storeBindings, store: f.first }, /either/]
  ] as const) expect(() => create(wiring)).toThrow(reason);
  expect(f.sourceOrder.admitForDispatch).not.toHaveBeenCalled();
  expect(f.sourceOrder.advanceCoverage).not.toHaveBeenCalled();
  expect(f.counts()).toEqual({ firstCalls: 0, seedReads: 0 });
});
