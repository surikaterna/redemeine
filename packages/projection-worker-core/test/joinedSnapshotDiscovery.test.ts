import { randomUUID } from 'node:crypto';
import { expect, jest, test } from '@jest/globals';
import type { ProjectionSourceCommitStorePort } from '@redemeine/projection-runtime-core';
import { createInMemoryJoinedSourceCommitStore } from '../../projection-runtime-store-inmemory/src';
import { definition, joinedFixtureScope, orderId, routed, snapshot, type State, turn } from '../../projection-transport/integration/joinMembershipFixture';
import { evidence, fixtureRuntime, generation, read, type State as SeedState, viewFixture } from '../../projection-transport/integration/joinSeedFixture';
import { order } from '../../projection-transport/integration/joinSeedScenarios';
import { createProjectionCommitCoordinator } from '../src';
import { executeProjectionDefinition } from '../src/projectionDefinitionExecutor';
import { createProjectionLaneScheduler, observeProjectionReadActivityForTest } from '../src/targetLaneScheduler';

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

// Capture the original same-store evidence used by the writer. Tests place their
// concurrency gates after this complete read, not between the two fixture lookups.
function coalescedFixture<T>(native: ProjectionSourceCommitStorePort<T>) {
  const load = jest.fn<ProjectionSourceCommitStorePort<T>['loadProjectionSourceCommitSnapshot']>(async (request) => {
    const discovery = request.joinedTargetDiscovery;
    if (!discovery) return native.loadProjectionSourceCommitSnapshot(request);
    const observed = await native.loadProjectionSourceCommitSnapshot(request);
    if (observed.ownRecordSequence !== null && observed.ownRecordSequence >= discovery.commitSequence) return observed;
    const targets = new Set(discovery.eventTargetDocumentIds);
    for (const row of observed.joinMemberships ?? []) for (const id of row.targetDocumentIds) targets.add(id);
    return native.loadProjectionSourceCommitSnapshot({ ...request, targetDocumentIds: [...targets].sort() });
  });
  const write = jest.fn(native.commitProjectionSourceCommit.bind(native));
  const store: ProjectionSourceCommitStorePort<T> = {
    loadProjectionSourceCommitSnapshot: load, commitProjectionSourceCommit: write, joinMembershipCapability: 'set-v1',
    sourceCommitSnapshotCapability: 'revision-cas-v1', joinedSourceCommitSnapshotCapability: 'membership-targets-v1',
    projectionChangesCapability: 'atomic-turn-receipts-v1', joinSeedCapability: 'atomic-join-seed-v1'
  };
  return { store, load, write };
}

function fixture() {
  const { store: native, readChanges } = createInMemoryJoinedSourceCommitStore<State>(joinedFixtureScope);
  const { store, load, write } = coalescedFixture(native);
  const options = { store, lanes: createProjectionLaneScheduler(), generation: 'set-generation', maxConflictRetries: 2,
    definition: definition() };
  return { options, native, readChanges, load, write, execute: (input: ReturnType<typeof turn>) => executeProjectionDefinition(options, input) };
}

test('commit before coverage: uncovered replay calls the pure selector but not the handler or seed reader', async () => {
  const source = randomUUID();
  const commit = order(source, 0, [['assign', { to: 'A', amount: 5 }]]);
  const { store: native, readChanges } = createInMemoryJoinedSourceCommitStore<SeedState>({
    projectionName: 'boards', projectionGeneration: generation, joinSeedVersion: 1
  });
  const { store, load, write } = coalescedFixture(native);
  const provider = jest.fn(async (id: string) => ({ state: { booking: { total: 25 } },
    provenance: evidence(id, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 0 }) }));
  const { definition: view, reader } = viewFixture(provider);
  const stream = view.joinStreams![0]!;
  const select = jest.fn(stream.candidateSelectors!.assign!);
  const handler = jest.fn(stream.handlers.assign!);
  const initializer = jest.fn(view.joinInitializers![0]!.initialize);
  const backend = { store: () => store, history: async () => readChanges() };
  const { coverage, options } = fixtureRuntime(backend, { reader, definition: { ...view,
    joinStreams: [{ ...stream, candidateSelectors: { assign: select }, handlers: { ...stream.handlers, assign: handler } }],
    joinInitializers: [{ ...view.joinInitializers![0]!, initialize: initializer }]
  } });
  const advance = jest.spyOn(options.sourceOrder, 'advanceCoverage').mockRejectedValueOnce(new Error('coverage not written'));
  const coordinator = createProjectionCommitCoordinator({ ...options, store });
  await expect(coordinator.process(commit)).resolves.toMatchObject({ status: 'retryable', reason: 'coverage not written',
    definitions: [{ outcome: { status: 'committed' } }] });
  expect(coverage.has(source)).toBe(false);
  expect(select).toHaveBeenCalledTimes(1);
  expect(handler).toHaveBeenCalledTimes(2); // Initial reduction and resumption with the acquired seed.
  expect(provider).toHaveBeenCalledTimes(1);
  expect(initializer).toHaveBeenCalledTimes(1);
  const committed = await read(backend, source, 'A');
  expect(committed).toMatchObject({ progress: 0, row: { revision: 1, targetDocumentIds: ['A'], seeds: [expect.any(Object)] },
    states: [{ total: 25 }] });
  const history = await backend.history();
  expect(history).toHaveLength(1);
  load.mockClear();
  await expect(coordinator.process(commit)).resolves.toMatchObject({ status: 'completed',
    definitions: [{ outcome: { status: 'deduplicated', attempts: 0 } }] });
  expect(load.mock.calls).toHaveLength(1);
  expect(load.mock.calls[0]?.[0].joinedTargetDiscovery?.eventTargetDocumentIds).toEqual(['A']);
  expect(coverage.get(source)).toBe(0);
  expect(select).toHaveBeenCalledTimes(2);
  await expect(coordinator.process(commit)).resolves.toMatchObject({ status: 'completed',
    definitions: [{ outcome: { status: 'deduplicated', attempts: 0 } }] });
  expect(load.mock.calls[1]?.[0]).toMatchObject({ links: [], targetDocumentIds: [], changeIdentity: { commitId: commit.commitId } });
  expect(select).toHaveBeenCalledTimes(2);
  expect(handler).toHaveBeenCalledTimes(2);
  expect(provider).toHaveBeenCalledTimes(1);
  expect(initializer).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledTimes(1);
  expect(advance).toHaveBeenCalledTimes(2);
  expect(await read(backend, source, 'A')).toEqual(committed);
  expect(await backend.history()).toEqual(history);
});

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

test.each([
  ['overlapping target (saved, not selected)', 'A', 'direct', 2, ['direct', 'routed']],
  ['disjoint target and membership', 'B', 'direct', 1, ['routed']],
  ['two disjoint discoveries', 'B', 'joined', 1, ['routed']],
  ['disjoint initial target but shared membership', 'B', 'attach', 3, ['routed']]
] as const)('%s: counts joined reads when another turn starts and finishes during discovery', async (_label, target, action, reads, visits) => {
  const { execute, load, write, native } = fixture();
  // Persist A as a saved member, so the first overlap cannot be determined from selectors alone.
  await expect(execute(turn(randomUUID(), 0, 'A', [['attach']], 'Board'))).resolves.toMatchObject({ status: 'committed' });
  load.mockClear();
  write.mockClear();
  const original = load.getMockImplementation()!;
  const discoveryRead = signal();
  const release = signal();
  load.mockImplementationOnce(async (request) => {
    const result = await original(request);
    discoveryRead.resolve();
    await release.promise;
    return result;
  });
  const source = randomUUID();
  const priorSource = randomUUID();
  const joined = execute(turn(source, 0, orderId, [[routed]]));
  await discoveryRead.promise;
  try {
    const prior = action === 'joined' ? turn(priorSource, 0, 'order-41', [[routed, { targets: [target], to: target }]])
      : turn(priorSource, 0, target, [[action]], 'Board');
    await expect(execute(prior)).resolves.toMatchObject({ status: 'committed' });
  } finally {
    release.resolve();
  }
  await expect(joined).resolves.toEqual({ status: 'committed', attempts: action === 'attach' ? 2 : 1 });
  const joinedLoads = load.mock.calls.filter(([r]) => r.sourceId === source);
  const priorLoads = load.mock.calls.filter(([r]) => r.sourceId === priorSource);
  expect(priorLoads).toHaveLength(action === 'joined' ? 1 : action === 'attach' ? 3 : 2);
  expect(joinedLoads.map(([r]) => [r.joinedTargetDiscovery !== undefined, r.targetDocumentIds]))
    .toEqual([[true, []], ...(reads >= 2 ? [[false, ['A']]] : []), ...(reads === 3 ? [[false, ['A', 'B']]] : [])]);
  expect(write.mock.calls.map(([r]) => r.commit.streamId)).toEqual([priorSource, source]);
  const lastJoinedRead = load.mock.calls.lastIndexOf(joinedLoads.at(-1)!);
  expect(write.mock.calls[1]?.[1]).toBe(await load.mock.results[lastJoinedRead]?.value);
  const [a, b] = (await snapshot(native, source, ['A', 'B'])).targets;
  expect(a?.state?.visits).toEqual(['root-attach', ...visits]);
  if (target === 'B') expect(b?.state?.visits).toEqual(action === 'attach' ? ['root-attach', 'routed'] : [action === 'joined' ? 'routed' : 'direct']);
});

test.each([
  { title: 'shared membership already pending', target: 'B', activeFirst: true, wasApplied: false, initialReads: 1, totalReads: 3 },
  { title: 'shared membership starts during discovery', target: 'B', activeFirst: false, wasApplied: false, initialReads: 2, totalReads: 4 },
  { title: 'shared membership durable but not acknowledged', target: 'B', activeFirst: false, wasApplied: true, initialReads: 2, totalReads: 3 },
  { title: 'a saved target is still reserved', target: 'A', activeFirst: true, wasApplied: false, initialReads: 1, totalReads: 2 }
] as const)('$title does not bypass target lanes or the membership fence', async ({ target, activeFirst, wasApplied, initialReads, totalReads }) => {
  const { execute, load, write, native } = fixture();
  await expect(execute(turn(randomUUID(), 0, 'A', [['attach']], 'Board'))).resolves.toMatchObject({ status: 'committed' });
  const focus = randomUUID(), peer = randomUUID();
  const observed = signal(), resumeRead = signal(), focusWriting = signal(), resumeFocus = signal();
  const peerWriting = signal(), resumePeer = signal();
  const originalLoad = load.getMockImplementation()!;
  const originalWrite = write.getMockImplementation()!;
  load.mockImplementation(async (request) => {
    const snapshot = await originalLoad(request);
    if (request.sourceId === focus && request.joinedTargetDiscovery) {
      observed.resolve();
      await resumeRead.promise;
    }
    return snapshot;
  });
  write.mockImplementation(async (request, snapshot) => {
    if (request.commit.streamId === peer) {
      const applied = wasApplied ? await originalWrite(request, snapshot) : undefined;
      peerWriting.resolve();
      await resumePeer.promise;
      if (applied) return applied;
    }
    if (request.commit.streamId === focus) { focusWriting.resolve(); await resumeFocus.promise; }
    return originalWrite(request, snapshot);
  });
  const runPeer = () => execute(turn(peer, 0, target, [[target === 'A' ? 'direct' : 'attach']], 'Board'));
  let competing = activeFirst ? runPeer() : undefined;
  if (activeFirst) await peerWriting.promise;
  const joined = execute(turn(focus, 0, orderId, [[routed]]));
  await observed.promise;
  competing ??= runPeer();
  await peerWriting.promise;
  const readsFor = (id: string) => load.mock.calls.filter(([r]) => r.sourceId === id);
  const writesFor = () => write.mock.calls.filter(([r]) => r.commit.streamId === focus);
  const conflict = target === 'B' && !wasApplied;
  try {
    resumeRead.resolve();
    if (conflict) await focusWriting.promise;
    else await new Promise<void>((complete) => setImmediate(complete));
    expect(readsFor(focus)).toHaveLength(initialReads);
    expect(writesFor()).toHaveLength(Number(conflict));
    resumePeer.resolve();
    await expect(competing).resolves.toMatchObject({ status: 'committed' });
  } finally {
    resumeFocus.resolve();
    resumePeer.resolve();
  }
  await expect(joined).resolves.toMatchObject({ status: 'committed' });
  expect(readsFor(focus)).toHaveLength(totalReads);
  expect(readsFor(peer)).toHaveLength(target === 'A' ? 2 : 3);
  expect(writesFor()).toHaveLength(conflict ? 2 : 1);
  if (conflict) {
    const firstWrite = write.mock.calls.findIndex(([r]) => r.commit.streamId === focus);
    await expect(write.mock.results[firstWrite]?.value).resolves.toMatchObject({ status: 'rejected', category: 'conflict' });
  }
  if (target === 'B') expect(readsFor(focus).at(-1)?.[0].targetDocumentIds).toEqual(['A', 'B']);
  const [a, b] = (await snapshot(native, focus, ['A', 'B'])).targets;
  expect(a?.state?.visits).toEqual(target === 'A' ? ['root-attach', 'direct', 'routed'] : ['root-attach', 'routed']);
  if (target === 'B') expect(b?.state?.visits).toEqual(['root-attach', 'routed']);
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
  expect(observeProjectionReadActivityForTest(options.lanes)).toEqual({ targets: 0, membershipWrites: 0, observations: 0 });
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
  const { options, load, native, readChanges, write } = fixture();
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
  expect(readChanges()).toHaveLength(Number(forward));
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
