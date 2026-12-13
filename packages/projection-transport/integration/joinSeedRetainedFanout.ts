import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  isNativeProjectionCaptureSnapshot, prepareProjectionSeedWrite, type ProjectionSourceCommitStorePort
} from '@redemeine/projection-runtime-core';
import { bindJoinSeedReader, createProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import { createProjection, joinInitializer } from '../../projection/src';
import { turn } from './joinMembershipFixture';
import { evidence, fixtureRuntime, generation, type Backend } from './joinSeedFixture';

const Board = { aggregateType: 'Board', pure: { eventProjectors: { attach() {} } } };
const Order = { aggregateType: 'Order', initialState: { basis: 42 }, pure: { eventProjectors: { delta() {} } } };
const binding = joinInitializer(Order, { from: 'snapshot' });
const count = 100;
const ids = Array.from({ length: count }, (_, i) => `target-${String(i).padStart(3, '0')}`);
const links = ids.map((id) => ({ aggregateType: 'Order', aggregateId: `order-${id}` }));
const fences = links.map((source, i) => ({
  ...source, targetDocumentIds: [ids[i]!], seeds: [{ targetDocumentId: ids[i]!, provenance: evidence(source.aggregateId, 'snapshot', { kind: 'unknown' }) }]
}));
const iso = '2026-03-01T04:05:06.789Z';
export type RetainedFanoutState = { stamp: Date | string; order: string; visits: number; untouched: { line: number }[] };
type Store = ProjectionSourceCommitStorePort<RetainedFanoutState>;
const shape = { projectionName: 'boards', projectionGeneration: generation, joinSeedVersion: 1 } as const;
const trigger = () => turn(randomUUID(), 0, 'fanout', [['attach']], 'Board');

function fanoutFixture() {
  let providers = 0;
  let initializers = 0;
  const definition = createProjection('boards', (id): RetainedFanoutState => { throw new Error(`Missing target ${id}`); })
    .identity(() => ids)
    .from(Board, { attach(draft, _event, ctx) { ctx.subscribeTo(binding, draft.order); draft.visits++; } })
    .join(Order, { delta() {} }).joinRight(Order, {})
    .onJoinInitialize(binding, () => { initializers++; })
    .deduplication({ strategy: 'own_record' }).buildCommitDefinition();
  const reader = bindJoinSeedReader(binding, {
    seedGeneration: 'producer-g1', policy: 'bestEffort',
    async readOne(id) { providers++; throw new Error(`Retained membership requested provider for ${id}`); }
  });
  return { definition, reader, assertNoSeeds() { assert.deepEqual([providers, initializers], [0, 0]); } };
}

function writeFixture(store: Store, stamp: Date | string, conflict = false) {
  const commit = trigger();
  return applyFixtureTurn(store, {
    projectionName: shape.projectionName, projectionGeneration: generation, version: 1, mode: 'atomic-all', commit, stagedLinks: [],
    finalDocuments: (conflict ? ids.slice(0, 1) : ids).map((targetDocumentId, i) => ({
      targetDocumentId, expectedRevision: conflict ? 1 : null,
      finalDocument: { stamp, order: links[i]!.aggregateId, visits: 0, untouched: Array.from({ length: 16 }, (_, line) => ({ line })) },
      statePatch: { kind: 'full', reason: 'unrepresentable-patch' }
    })),
    ...(!conflict ? { joinSeedVersion: 1, joinMembershipFences: fences.map((row) => ({ ...row, expectedRevision: null })) } : { joinMembershipFences: [] }),
    progress: { strategy: 'own_record', source: { sourceId: commit.streamId, expectedSequence: null, finalSequence: 0 } }
  });
}

function observeStore(store: Store, stamp: Date | string, compatibility: boolean, injectConflict: boolean, mongo: boolean) {
  const loads: [number, number][] = [];
  const writes: string[] = [];
  let writing = false;
  const port: Store = {
    joinMembershipCapability: store.joinMembershipCapability, joinSeedCapability: store.joinSeedCapability,
    sourceCommitSnapshotCapability: compatibility ? undefined : store.sourceCommitSnapshotCapability,
    async loadProjectionSourceCommitSnapshot(request) {
      loads.push([request.targetDocumentIds.length, request.links.length]);
      assert.deepEqual(request.links, links.slice(0, request.links.length));
      assert.equal(request.prepareSourceCommit === true, !compatibility);
      assert.equal(request.changeIdentity, undefined);
      const observed = await store.loadProjectionSourceCommitSnapshot(request);
      assert.equal(isNativeProjectionCaptureSnapshot(observed), mongo && !compatibility);
      return observed;
    },
    async commitProjectionSourceCommit(request, observed) {
      assert.equal(observed?.joinedCommitEvidenceCapability, 'read-bound-original-v2');
      assert.equal(request.joinedCommitReadId, observed?.joinedCommitReadId);
      assert.equal(isNativeProjectionCaptureSnapshot(observed!), mongo && !compatibility);
      assert.equal(request.finalDocuments.length, count);
      assert.deepEqual(request.joinMembershipFences, fences.map((row) => ({ ...row, expectedRevision: 1 })));
      assert.equal(prepareProjectionSeedWrite(request), request, 'Retained edges must bypass raw metadata copying.');
      if (mongo && !compatibility) {
        const states = new Map(observed?.targets.map(({ targetDocumentId, state }) => [targetDocumentId, state]));
        for (const { targetDocumentId, finalDocument } of request.finalDocuments) {
          assert.equal(finalDocument.untouched, states.get(targetDocumentId)?.untouched);
        }
      }
      if (injectConflict && !writes.length) {
        const winner = await writeFixture(store, stamp, true);
        assert.equal(winner.status, 'committed', JSON.stringify(winner));
      }
      writing = true;
      try {
        const result = await store.commitProjectionSourceCommit(request, observed);
        writes.push(result.status === 'rejected' ? result.category : result.status);
        return result;
      } finally { writing = false; }
    }
  };
  return { port, loads, writes, writing: () => writing };
}

async function observeUntouchedLines<T>(execute: () => Promise<T>, writing: () => boolean) {
  const { getOwnPropertyDescriptor: descriptor, keys, entries, freeze } = Object;
  const { ownKeys } = Reflect;
  const visits = { beforeWrite: 0, storeWrite: 0 };
  function visit(value: unknown) {
    if (value && typeof value === 'object' && typeof descriptor(value, 'line')?.value === 'number') {
      visits[writing() ? 'storeWrite' : 'beforeWrite']++;
    }
  }
  Object.keys = (value) => { visit(value); return keys(value); };
  Object.entries = (value: object) => { visit(value); return entries(value); };
  Object.freeze = ((value: object) => { visit(value); return freeze(value); }) as typeof freeze;
  Reflect.ownKeys = (value) => { visit(value); return ownKeys(value); };
  Object.getOwnPropertyDescriptor = (value, key) => { if (key === 'line') visit(value); return descriptor(value, key); };
  try { return { result: await execute(), visits }; } finally {
    Object.assign(Object, { keys, entries, freeze, getOwnPropertyDescriptor: descriptor });
    Reflect.ownKeys = ownKeys;
  }
}

async function assertStored(backend: Backend<RetainedFanoutState>, sourceId: string, stamp: Date | string,
  completed: boolean, conflict: boolean) {
  const snapshot = await backend.store().loadProjectionSourceCommitSnapshot({
    ...shape, joinMembership: 'set-v1', targetDocumentIds: ids, links, sourceId, progressStrategy: 'own_record'
  });
  const increment = Number(completed);
  assert.equal(snapshot.ownRecordSequence, completed ? 0 : null);
  assert.deepEqual(snapshot.joinMemberships, fences.map((row) => ({ ...row, revision: 1 + increment })));
  assert.equal(snapshot.targets.length, count);
  for (const [i, doc] of snapshot.targets.entries()) {
    assert.equal(doc.targetDocumentId, ids[i]);
    assert.equal(doc.revision, 1 + increment + Number(conflict && i === 0));
    assert.equal(doc.state?.visits, increment);
    assert.equal(doc.state?.order, links[i]?.aggregateId);
    assert.deepEqual(doc.state?.stamp, stamp);
  }
  assert.equal((await backend.history()).length, 0);
}

export async function retainedFanout(backend: Backend<RetainedFanoutState>, compatibility: boolean, mongo: boolean,
  kind: 'date' | 'iso' | 'date-occ') {
  const stamp = kind === 'iso' ? iso : new Date(iso);
  const conflict = kind === 'date-occ';
  const fixture = fanoutFixture();
  const runtime = fixtureRuntime(backend, fixture, false);
  const store = backend.store();
  assert.equal((await writeFixture(store, stamp)).status, 'committed');
  const { port, loads, writes, writing } = observeStore(store, stamp, compatibility, conflict, mongo);
  const commit = trigger();
  const start = () => createProjectionCommitCoordinator({ ...runtime.options, store: port, maxConflictRetries: 0,
    stateValidation: { load: false, changes: false } });
  const probe = mongo && !compatibility && kind === 'iso'
    ? await observeUntouchedLines(() => start().process(commit), writing) : undefined;
  if (probe) assert.equal(probe.visits.storeWrite, 0, 'Prepared store writes must not enumerate or freeze untouched lines.');
  const first = probe?.result ?? await start().process(commit);
  const attempts = kind === 'iso' ? 2 : count + 1;
  assert.equal(first.status, conflict ? 'retryable' : 'completed', JSON.stringify(first));
  assert.deepEqual(first.processedSequences, conflict ? [] : [0]);
  assert.equal(first.definitions[0]?.outcome.status, conflict ? 'conflict' : 'committed', JSON.stringify(first));
  assert.equal(first.definitions[0]?.outcome.attempts, attempts);
  const expectedLoads = [[0, 0], ...(kind === 'iso' ? [[count, 0], [count, count]]
    : Array.from({ length: count + 1 }, (_, i) => [count, i]))];
  assert.deepEqual(loads, expectedLoads);
  assert.deepEqual(writes, [conflict ? 'conflict' : 'committed']);
  assert.equal(runtime.coverage.get(commit.streamId), conflict ? undefined : 0);
  await assertStored(backend, commit.streamId, stamp, !conflict, conflict);
  loads.length = 0;
  const delivery = await start().process(commit);
  assert.equal(delivery.status, 'completed', JSON.stringify(delivery));
  assert.equal(delivery.definitions[0]?.outcome.status, conflict ? 'committed' : 'deduplicated');
  assert.equal(delivery.definitions[0]?.outcome.attempts, conflict ? attempts : 0);
  assert.deepEqual(loads, conflict ? expectedLoads : [[0, 0]]);
  assert.deepEqual(writes, conflict ? ['conflict', 'committed'] : ['committed']);
  assert.equal(runtime.coverage.get(commit.streamId), 0);
  fixture.assertNoSeeds();
  await assertStored(backend, commit.streamId, stamp, true, conflict);
  console.log(JSON.stringify({ scenario: 'retained-fanout', kind, mongo, compatibility, firstSnapshots: expectedLoads.length,
    redeliverySnapshots: loads.length, writes, untouchedLines: count * 16, observedLineVisits: probe?.visits }));
}
import { applyFixtureTurn } from './witnessFixtureTurn';
