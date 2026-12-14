import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { joinInitializer } from '@redemeine/projection';
import * as contract from '@redemeine/projection/seed-contract';
import * as core from '@redemeine/projection-runtime-core';
import { InMemoryGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-inmemory';
import { bindJoinSeedReader, createGreenfieldProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import * as esm from './projection-packed-authoring.mjs';
import cjs from './projection-packed-authoring.cjs';

const require = createRequire(import.meta.url);
const seam = '@redemeine/projection/seed-contract';
const dist = new URL('./node_modules/@redemeine/projection/dist/', import.meta.url);
assert.equal(import.meta.resolve(seam), new URL('seed-contract.js', dist).href);
assert.equal(require.resolve(seam), fileURLToPath(new URL('seed-contract.cjs', dist)));
assert.deepEqual(Object.keys(contract).sort(), ['isJoinSeedBinding', 'validateJoinInitializers']);
assert.deepEqual(Object.keys(require(seam)).sort(), Object.keys(contract).sort());
assert(!('createProjection' in core));
assert(!('joinInitializer' in core));

const sourceId = '00112233-4455-6677-8899-aabbccddeeff';
const input = {
  streamId: sourceId,
  commitId: '00000000-0000-4000-8000-000000000001',
  commitSequence: 0,
  events: [
    {
      eventId: '00000000-0000-4000-8000-000000000002',
      aggregateType: 'Board',
      aggregateId: 'A',
      eventIndex: 0,
      streamVersion: 1,
      type: 'attach',
      payload: { amount: 2 },
      timestamp: '2026-12-02T00:00:00Z'
    }
  ]
};

function bind(binding, state, onRead) {
  return bindJoinSeedReader(binding, {
    seedGeneration: 'seed-v1',
    policy: 'bestEffort',
    async readOne(aggregateId) {
      onRead();
      return {
        state,
        provenance: {
          aggregateType: binding.sourceAggregateType,
          aggregateId,
          documentId: aggregateId,
          from: binding.from,
          seedName: binding.seedName,
          seedGeneration: 'seed-v1',
          position: { kind: 'unknown' }
        }
      };
    }
  });
}

function rejectInvalidReaders(fixture, register, snapshotReader, namedReader) {
  const fresh = joinInitializer(fixture.order, { from: 'snapshot' });
  const shouldNotRead = () => {
    throw new Error('Registration must not read.');
  };
  assert.throws(() => bind(Object.freeze({ ...fixture.snapshot }), {}, shouldNotRead), /Invalid join seed reader/);
  assert.throws(() => register([bind(fresh, {}, shouldNotRead), namedReader]), /authentic reader/i);
  assert.throws(() => register([{ ...snapshotReader }, namedReader]), /authentic reader/i);
  assert.throws(() => register([snapshotReader, snapshotReader]), /authentic reader/i);
}

async function dispatch(fixture, strategy) {
  fixture.verifyStandalone();
  assert(contract.isJoinSeedBinding(fixture.snapshot));
  assert(require(seam).isJoinSeedBinding(fixture.named));
  const store = new InMemoryGreenfieldProjectionStore();
  const definition = fixture.authored(strategy);
  const scope = { projectionName: definition.name, projectionGeneration: 'v1' };
  const register = (joinSeedReaders) =>
    createGreenfieldProjectionCommitCoordinator({
      store,
      definitions: [{ definition, generation: scope.projectionGeneration, projectionChanges: 'history', joinSeedReaders }]
    });
  let reads = 0;
  const snapshotReader = bind(fixture.snapshot, { inventory: [7] }, () => reads++);
  const namedReader = bind(fixture.named, { total: 31 }, () => reads++);
  rejectInvalidReaders(fixture, register, snapshotReader, namedReader);
  const runtime = register([snapshotReader, namedReader]);
  assert.equal((await runtime.process(input)).status, 'completed');
  assert.equal((await runtime.process(input)).status, 'completed');
  assert.equal(reads, 2);
  const view = store.inspectTarget({ ...scope, sourceId, progressPlacement: strategy }, 'A');
  assert.deepEqual([view.state.count, view.sequence, store.inspectHistory().length], [42, 0, 1]);
  assert.deepEqual(store.inspectMembers(scope, { aggregateType: 'Order', aggregateId: 'order-1' }), ['A']);
  assert.deepEqual(store.inspectMembers(scope, { aggregateType: 'Port', aggregateId: 'port-1' }), ['A']);
  assert.deepEqual(store.inspectMembers(scope, { aggregateType: 'Vessel', aggregateId: 'vessel-1' }), ['A']);
}

for (const fixture of [esm, cjs]) {
  for (const strategy of ['in_document', 'own_record']) await dispatch(fixture, strategy);
}
