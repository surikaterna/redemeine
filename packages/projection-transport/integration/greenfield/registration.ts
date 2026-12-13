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
      .deduplication({ strategy: 'in_document' })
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
  const unsupported = /do not support join seed initializers or reader registrations/;
  for (const definition of seeded) {
    await assert.rejects(openGreenfieldProjectionService({ ...options, definitions: [{ ...registration, definition }] }), unsupported);
  }
  const reader = bindJoinSeedReader(snapshot, {
    seedGeneration: 'snapshot-v1',
    policy: 'bestEffort',
    async readOne() {
      assert.fail('Greenfield read a seed');
    }
  });
  await assert.rejects(
    openGreenfieldProjectionService({
      ...options,
      definitions: [
        // @ts-expect-error Indexed reader options are also rejected at runtime for JavaScript hosts.
        { ...registration, definition: make().build(), joinSeedReaders: [reader] }
      ]
    }),
    unsupported
  );
  const mixed = make().joinRight(order, {}).join(port, {}).build();
  await assert.rejects(
    openGreenfieldProjectionService({ ...options, definitions: [{ ...registration, definition: mixed }] }),
    /Ambiguous greenfield set-v1 join/
  );
  assert.equal(f.trace.commands.size, 0);
  assert.equal(f.trace.settled.length, 0);
  assert.equal(f.measured?.rabbit.connections, 0);
  assert.equal(f.measured?.mongo.connections, 0);
  await f.mark(false);
  console.log('Greenfield service rejected both seed declarations, an indexed reader and ambiguous mixed joins before owner or network admission.');
}
