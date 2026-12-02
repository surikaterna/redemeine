import { randomUUID } from 'node:crypto';
import { expect, jest, test } from '@jest/globals';
import type { ProjectionSourceCommitStorePort } from '@redemeine/projection-runtime-core';
import { InMemoryProjectionStore } from '../../projection-runtime-store-inmemory/src';
import { definition, orderId, routed, snapshot, type State, turn } from '../../projection-transport/integration/joinMembershipFixture';
import { executeProjectionDefinition } from '../src/projectionDefinitionExecutor';
import { createProjectionLaneScheduler } from '../src/targetLaneScheduler';

type Loader = ProjectionSourceCommitStorePort<State>['loadProjectionSourceCommitSnapshot'];

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function fixture() {
  const native = new InMemoryProjectionStore<State>();
  const load = jest.fn<Loader>(async (request) => {
    const discovery = request.joinedTargetDiscovery;
    if (!discovery) return native.loadProjectionSourceCommitSnapshot(request);
    const { joinMemberships } = await native.loadProjectionSourceCommitSnapshot(request);
    const targets = new Set(discovery.eventTargetDocumentIds);
    for (const row of joinMemberships ?? []) for (const id of row.targetDocumentIds) targets.add(id);
    return native.loadProjectionSourceCommitSnapshot({ ...request, targetDocumentIds: [...targets].sort() });
  });
  const write = jest.fn(native.commitProjectionSourceCommit.bind(native));
  const store: ProjectionSourceCommitStorePort<State> = {
    loadProjectionSourceCommitSnapshot: load, commitProjectionSourceCommit: write, joinMembershipCapability: 'set-v1',
    sourceCommitSnapshotCapability: 'revision-cas-v1', joinedSourceCommitSnapshotCapability: 'membership-targets-v1',
    projectionChangesCapability: 'atomic-turn-receipts-v1'
  };
  const options = { store, lanes: createProjectionLaneScheduler(), generation: 'set-generation', maxConflictRetries: 2,
    definition: definition() };
  return { options, native, load, write, execute: (input: ReturnType<typeof turn>) => executeProjectionDefinition(options, input) };
}

test('one prepared discovery read drives the joined turn and fences a skipped absent candidate', async () => {
  const { execute, load, write, native } = fixture();
  const source = randomUUID();
  await expect(execute(turn(source, 0, orderId, [[routed, { targets: ['A', 'B'], canceled: true, to: 'A' }]])))
    .resolves.toEqual({ status: 'committed', attempts: 1 });
  expect(load.mock.calls).toHaveLength(1);
  expect(load.mock.calls[0]?.[0]).toMatchObject({ targetDocumentIds: [], prepareSourceCommit: true,
    joinedTargetDiscovery: { eventTargetDocumentIds: ['A', 'B'], commitSequence: 0 } });
  expect(write.mock.calls[0]?.[0]).toMatchObject({
    absentCandidateDocumentIds: ['B'],
    joinMembershipFences: [{ expectedRevision: null, targetDocumentIds: ['A'] }]
  });
  expect((await snapshot(native, source, ['A', 'B'])).targets.map(({ revision }) => revision)).toEqual([1, null]);
});

test('a primary-only set turn loads under its known lane and never requests membership rows', async () => {
  const { execute, load } = fixture();
  await expect(execute(turn(randomUUID(), 0, 'A', [['direct']], 'Board'))).resolves.toEqual({ status: 'committed', attempts: 1 });
  expect(load.mock.calls.map(([r]) => [r.links, r.targetDocumentIds, r.joinedTargetDiscovery]))
    .toEqual([[[], [], undefined], [[], ['A'], undefined]]);
});

test('an overlapping lane completing during discovery causes a fresh read before reduction', async () => {
  const { execute, load, write } = fixture();
  const original = load.getMockImplementation()!;
  const discoveryRead = signal();
  const release = signal();
  load.mockImplementationOnce(async (request) => {
    const result = await original(request);
    discoveryRead.resolve();
    await release.promise;
    return result;
  });
  const joined = execute(turn(randomUUID(), 0, orderId, [[routed, { targets: ['A'] }]]));
  await discoveryRead.promise;
  const prior = await execute(turn(randomUUID(), 0, 'A', [['direct']], 'Board'));
  release.resolve();
  expect(prior.status).toBe('committed');
  await expect(joined).resolves.toEqual({ status: 'committed', attempts: 1 });
  expect(load.mock.calls.map(([r]) => [r.joinedTargetDiscovery !== undefined, r.targetDocumentIds]))
    .toEqual([[true, []], [false, []], [false, ['A']], [false, ['A']]]);
  expect(write.mock.calls[1]?.[0].finalDocuments[0]?.finalDocument.visits).toEqual(['direct', 'routed']);
});

test('expansion and an OCC conflict discard the prepared routing snapshot without rerunning selectors', async () => {
  const { options, load, write, native } = fixture();
  const stream = options.definition.joinStreams![0]!;
  const select = jest.fn(stream.candidateSelectors![routed]!);
  const joined = { ...options.definition, joinStreams: [{ ...stream, candidateSelectors: { [routed]: select } }] };
  write.mockResolvedValueOnce({ version: 1, status: 'rejected', category: 'conflict', retryable: true, reason: 'fenced' });
  const source = randomUUID();
  const result = await executeProjectionDefinition({ ...options, definition: joined },
    turn(source, 0, orderId, [[routed, { targets: ['A'], extra: 'new-order' }]]));
  expect(result).toMatchObject({ status: 'committed' });
  expect(select).toHaveBeenCalledTimes(1);
  expect(load.mock.calls.map(([r]) => [r.joinedTargetDiscovery !== undefined, r.links.map(({ aggregateId }) => aggregateId)]))
    .toEqual([[true, [orderId]], [false, [orderId, 'new-order']], [false, [orderId]], [false, [orderId]], [false, [orderId, 'new-order']]]);
  const [first, retry] = write.mock.calls;
  expect(first?.[0].joinedCommitReadId).toBe(first?.[1]?.joinedCommitReadId);
  expect(retry?.[0].joinedCommitReadId).toBe(retry?.[1]?.joinedCommitReadId);
  expect(retry?.[0].joinedCommitReadId).not.toBe(first?.[0].joinedCommitReadId);
  expect((await snapshot(native, source, ['A'])).targets[0]?.state?.visits).toEqual(['routed']);
});

test.each([
  ['committed', 'deduplicated', undefined],
  ['missing', 'terminal', 'Detected legacy writer after first touch: A'],
  ['mismatch', 'terminal', 'projection change source commit or collection identity mismatch'],
  ['unavailable', 'ambiguous', 'receipt unavailable']
] as const)('coalesced read errors defer to %s exact receipt evidence', async (proof, status, reason) => {
  const { options, load, write } = fixture();
  load.mockRejectedValueOnce(new Error('Detected legacy writer after first touch: A'));
  if (proof === 'unavailable') load.mockRejectedValueOnce(new Error('receipt unavailable'));
  else load.mockResolvedValueOnce({ targets: [], links: [], ownRecordSequence: null, changeReceipt: proof });
  const result = await executeProjectionDefinition({ ...options, projectionChanges: 'views' },
    turn(randomUUID(), 0, orderId, [[routed, { targets: ['A'] }]]));
  expect(result).toMatchObject({ status, ...(reason ? { reason } : {}) });
  expect(load.mock.calls).toHaveLength(2);
  expect(load.mock.calls[0]?.[0].joinedTargetDiscovery).toBeDefined();
  expect(load.mock.calls[1]?.[0]).toMatchObject({ targetDocumentIds: [], links: [], changeIdentity: { collection: 'views' } });
  expect(write).not.toHaveBeenCalled();
});

test('a set-v1 store without negotiated absence support cannot receive an unsafe commit', async () => {
  const { execute, load, write } = fixture();
  const original = load.getMockImplementation()!;
  load.mockImplementation(async (request) => {
    const { joinCandidateAbsenceCapability: _, ...legacy } = await original(request);
    return legacy;
  });
  const result = await execute(turn(randomUUID(), 0, orderId, [[routed, { targets: ['A'], skip: true }]]));
  expect(result).toMatchObject({ status: 'terminal', reason: 'Store cannot fence joined candidate document absences.' });
  expect(write).not.toHaveBeenCalled();
});

test.each(['original', 'missing', 'second-read'] as const)('joined forwarding requires the original snapshot: %s', async (evidence) => {
  const { options, load, native, write } = fixture();
  const forward = evidence === 'original';
  write.mockImplementation(async (request, observed) => {
    if (evidence !== 'second-read') return native.commitProjectionSourceCommit(request, forward ? observed : undefined);
    const later = await load.getMockImplementation()!(load.mock.calls[0]![0]);
    expect(later.joinedCommitReadId).toBeDefined();
    expect(later.joinedCommitReadId).not.toBe(observed?.joinedCommitReadId);
    return native.commitProjectionSourceCommit(request, later);
  });
  const source = randomUUID();
  const result = await executeProjectionDefinition({ ...options, projectionChanges: 'views' },
    turn(source, 0, orderId, [[routed, { targets: ['A'], to: 'A' }]]));
  expect(result).toMatchObject(forward ? { status: 'committed' }
    : { status: 'terminal', reason: 'Joined commit requires the original snapshot from this store.' });
  expect(write.mock.calls[0]?.[0].mode).toBe('atomic-all-joined-witnessed');
  expect(write.mock.calls[0]?.[0].joinedCommitReadId).toBe(write.mock.calls[0]?.[1]?.joinedCommitReadId);
  expect(write.mock.calls[0]?.[1]).toBe(await load.mock.results[0]?.value);
  const durable = await snapshot(native, source, ['A']);
  expect(durable.ownRecordSequence).toBe(forward ? 0 : null);
  expect(durable.targets[0]?.revision).toBe(forward ? 1 : null);
  expect(durable.joinMemberships?.[0]?.revision).toBe(forward ? 1 : null);
  expect(native.getProjectionChanges()).toHaveLength(Number(forward));
});

test('joined readiness requires negotiated commit evidence before invoking the writer', async () => {
  const { execute, load, write } = fixture();
  const original = load.getMockImplementation()!;
  load.mockImplementation(async (request) => {
    const { joinedCommitEvidenceCapability: _, ...legacy } = await original(request);
    return legacy;
  });
  await expect(execute(turn(randomUUID(), 0, orderId, [[routed, { targets: ['A'] }]])))
    .resolves.toMatchObject({ status: 'terminal', reason: 'Store does not support required joined commit evidence.' });
  expect(write).not.toHaveBeenCalled();
});
