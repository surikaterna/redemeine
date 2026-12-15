import { expect, jest, test } from '@jest/globals';
import { ProjectionJoinCapacityError, type ProjectionSourceCommitStorePort } from '@redemeine/projection-runtime-core';
import { createProjectionLaneScheduler } from '../src';
import { executeProjectionDefinition } from '../src/projectionDefinitionExecutor';
import { ExtraDiscoveryTime, ProjectionSnapshotDiscovery } from '../src/projectionSnapshotDiscovery';
import { definition, orderId, type State, turn } from '../../projection-transport/integration/joinMembershipFixture';

const source = (aggregateId: string) => ({ aggregateType: 'Order', aggregateId });
const scope = { name: 'boards', generation: 'g1' };
const witnessedRead = {
  joinedCommitEvidenceCapability: 'read-bound-original-v2',
  joinedCommitReadId: '00000000-0000-4000-8000-000000000011'
} as const;

test('only unique required keys grow the validated set in an epoch', () => {
  const initial = source('event');
  const required = source('required');
  const optional = source('optional');
  const discovery = new ProjectionSnapshotDiscovery([initial], scope, true, true);
  expect(discovery.expand([initial], [optional])).toBe(false);
  expect(discovery.links).toEqual([initial, optional]);
  expect(discovery.expand([required, required])).toBe(true);
  expect(discovery.expand([required], [optional])).toBe(false);
  expect(discovery.expand([optional])).toBe(true);
  expect(discovery.hasSiblingLinks).toBe(false);
  discovery.reset();
  expect(discovery.links).toEqual([initial]);
  expect(discovery.expand([required])).toBe(true);
  expect(discovery.expand([required])).toBe(false);
});

test('a failed expansion leaves authoritative growth and speculative state unchanged', () => {
  const required = source(`a-${'x'.repeat(4_300_000)}`);
  const tooLargeTogether = source(`b-${'x'.repeat(4_300_000)}`);
  const discovery = new ProjectionSnapshotDiscovery([], scope, true, true);
  expect(discovery.expand([required], [tooLargeTogether])).toBe(true);
  expect(discovery.links).toEqual([required]);
  expect(() => discovery.expand([tooLargeTogether])).toThrow(ProjectionJoinCapacityError);
  expect(discovery.expand([required])).toBe(false);
  discovery.reset();
  expect(discovery.expand([tooLargeTogether])).toBe(true);
});

test('elapsed budget counts only measured additional discovery passes', () => {
  const budget = new ExtraDiscoveryTime();
  const now = jest.spyOn(performance, 'now').mockReturnValue(40_000);
  try {
    expect(budget.charge(undefined)).toBe(true);
    expect(budget.charge(37_000)).toBe(true);
    now.mockReturnValue(80_000);
    expect(budget.charge(undefined)).toBe(true);
    expect(budget.charge(78_000)).toBe(false);
  } finally { now.mockRestore(); }
});

test.each([true, false])('moving membership without growing required keys exhausts replans, prepared=%s', async (prepared) => {
  let loads = 0;
  const write = jest.fn<ProjectionSourceCommitStorePort<State>['commitProjectionSourceCommit']>();
  const store: ProjectionSourceCommitStorePort<State> = {
    joinMembershipCapability: 'set-v1',
    ...(prepared ? { sourceCommitSnapshotCapability: 'revision-cas-v1' } : {}),
    async loadProjectionSourceCommitSnapshot({ links }) {
      return { ...witnessedRead, ownRecordSequence: null, targets: [], links: [], joinMemberships: links.map((link) => ({
        ...link, revision: ++loads, targetDocumentIds: [`moved-${loads}`]
      })) };
    },
    commitProjectionSourceCommit: write
  };
  const outcome = await executeProjectionDefinition({
    definition: definition(), generation: scope.generation, lanes: createProjectionLaneScheduler(), store, maxConflictRetries: 0
  }, turn('00000000-0000-4000-8000-000000000010', 0, orderId, [['ordinary']]));
  expect(outcome).toEqual({ status: 'transient', retryable: true,
    reason: 'Projection replan budget exhausted without sufficient membership progress.', attempts: 4 });
  expect(loads).toBe(5);
  expect(write).not.toHaveBeenCalled();
});

test('slow ordinary snapshots keep their allowance; extra discovery stops cooperatively', async () => {
  let time = 0;
  const now = jest.spyOn(performance, 'now').mockImplementation(() => time);
  const write = jest.fn<ProjectionSourceCommitStorePort<State>['commitProjectionSourceCommit']>();
  const base = definition();
  const lengths: number[] = [];
  const store: ProjectionSourceCommitStorePort<State> = {
    joinMembershipCapability: 'set-v1',
    async loadProjectionSourceCommitSnapshot({ links, targetDocumentIds }) {
      lengths.push(links.length);
      time += lengths.length === 5 ? 2_000 : 6_000;
      return { ...witnessedRead, ownRecordSequence: null, links: [],
        targets: targetDocumentIds.map((targetDocumentId) => ({ targetDocumentId, state: null, revision: null, sourceProgress: {} })),
        joinMemberships: links.map((link) => ({ ...link, revision: null, targetDocumentIds: [] })) };
    },
    commitProjectionSourceCommit: write
  };
  try {
    const outcome = await executeProjectionDefinition({
      generation: scope.generation, lanes: createProjectionLaneScheduler(), store, maxConflictRetries: 0,
      definition: { ...base, fromStream: { ...base.fromStream, handlers: {
        direct(_draft, _event, ctx) { ctx.unsubscribeFrom({ aggregateType: 'Order' }, `new-${lengths.length}`); }
      } } }
    }, turn('00000000-0000-4000-8000-000000000010', 0, 'A', [['direct']], 'Board'));
    expect(outcome).toEqual({ status: 'transient', retryable: true,
      reason: 'Additional membership discovery time exhausted.', attempts: 5 });
    expect(lengths).toEqual([0, 0, 1, 2, 3, 4]);
    expect(write).not.toHaveBeenCalled();
  } finally { now.mockRestore(); }
});
