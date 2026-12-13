import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createProjection, joinInitializer } from '@redemeine/projection-runtime-core';
import { bindJoinSeedReader } from '@redemeine/projection-worker-core';
import { openGreenfieldProjectionService } from '../../src/greenfield';
import type { Fixture } from './fixture';

export async function unsupportedRegistrations(f: Fixture) {
  const primary = { aggregateType: 'Sailing', initialState: {}, pure: { eventProjectors: {} } };
  const order = { ...primary, aggregateType: 'Order', initialState: { count: 0 } };
  const port = { ...primary, aggregateType: 'Port' };
  const make = () =>
    createProjection('views', () => ({ count: 0 }))
      .from(primary, {})
      .deduplication({ strategy: 'own_record' })
      .join(order, {});
  const snapshot = joinInitializer(order, { from: 'snapshot' });
  const named = joinInitializer(order, {
    from: 'projection',
    projection: createProjection('totals', () => ({ total: 0 }))
      .from(order, {})
      .build()
  });
  const seeded = [
    make()
      .onJoinInitialize(snapshot, (draft, seed) => {
        draft.count = seed.count;
      })
      .build(),
    make()
      .onJoinInitialize(named, (draft, seed) => {
        draft.count = seed.total;
      })
      .build()
  ];
  // A missing child path also proves rejection precedes the attempt to acquire an owner.
  const options = { ...f.options, ownerDirectory: join(f.options.ownerDirectory, 'not-provisioned') };
  const registration = { generation: 'v1', viewCollection: 'views' };
  const missingOrExtra = /exactly one reader per binding/;
  for (const definition of seeded) {
    await assert.rejects(openGreenfieldProjectionService({ ...options, definitions: [{ ...registration, definition }] }), missingOrExtra);
  }
  const readerOptions = {
    seedGeneration: 'snapshot-v1',
    policy: 'bestEffort' as const,
    async readOne() {
      assert.fail('Greenfield read a seed');
    }
  };
  const reader = bindJoinSeedReader(snapshot, readerOptions);
  const wrongTokenReader = bindJoinSeedReader(joinInitializer(order, { from: 'snapshot' }), readerOptions);
  for (const [definition, joinSeedReaders, error] of [
    [make().build(), [reader], missingOrExtra],
    [seeded[0]!, [reader, reader], missingOrExtra],
    [seeded[0]!, [{ ...reader }], /authentic reader/],
    [seeded[0]!, [wrongTokenReader], /authentic reader/],
    [make().joinRight(order, {}).join(port, {}).build(), [], /Ambiguous greenfield set-v1 join/],
    [
      make()
        .join(port, {})
        .onJoinInitialize(snapshot, () => undefined)
        .build(),
      [reader],
      /Ambiguous greenfield set-v1 join/
    ]
  ] as const) {
    await assert.rejects(openGreenfieldProjectionService({ ...options, definitions: [{ ...registration, definition, joinSeedReaders }] }), error);
  }
  assert.equal(f.trace.commands.size, 0);
  assert.equal(f.trace.settled.length, 0);
  assert.equal(f.measured?.rabbit.connections, 0);
  assert.equal(f.measured?.mongo.connections, 0);
  await f.mark(false);
  console.log('Greenfield service rejected missing/extraneous seed readers and ambiguous mixed joins before owner or network admission.');
}
