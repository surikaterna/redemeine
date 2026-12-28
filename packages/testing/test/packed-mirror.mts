import assert from 'node:assert/strict';
import { createAggregate } from '@redemeine/aggregate';
import { createProjection } from '@redemeine/projection';
import { testProjection } from '@redemeine/testing';

// These public inferred types must remain nameable when a consumer emits declarations.
export const base = createProjection('base');
export const committed = base.deduplication({ strategy: 'own_record' });
export function makeBase(name: string) {
  return createProjection(name).identity((event) => event.aggregateId);
}

type Model = { status: 'empty' } | { status: 'active'; count: number };
const initial = (): Model => ({ status: 'empty' });
const orders = createAggregate<Model, 'orders'>('orders', initial())
  .events({
    tick(state) {
      if (state.status === 'active') state.count++;
    }
  })
  .build();
const event = { type: 'orders.tick.event', aggregateType: 'orders', aggregateId: 'one', payload: {}, sequence: 1, timestamp: '' };
const same = createProjection('same', initial).mirror(orders).build();
assert.deepEqual(testProjection(same).applyEvent(event).state, { status: 'empty' });
const repeated = committed
  .mirror(orders)
  .mirror(orders)
  .initialState(() => ({ status: 'active', count: 2 }))
  .buildCommitDefinition();
assert.deepEqual(testProjection(repeated).applyEvent(event).state, { status: 'active', count: 3 });
const extended = createProjection('extended', (id): Model & { audit: string } => ({ status: 'active', count: 0, audit: id }))
  .hooks({
    afterEach(state) {
      if (state.status === 'active') state.audit = state.count.toFixed();
    }
  })
  .mirror(orders)
  .build();
assert.equal(testProjection(extended).applyEvent(event).state.audit, '1');

const counter = createAggregate('counter', { total: 0 })
  .events({
    counted(state) {
      state.total++;
    }
  })
  .build();
const text = createAggregate('text', { title: '' })
  .events({
    counted(state) {
      state.title = state.title.toUpperCase();
    }
  })
  .build();
function view(source: typeof counter | typeof text) {
  return makeBase('either')
    .mirror(source)
    .initialState(() => ({ total: 0, title: 'ok' }))
    .build();
}
for (const source of [counter, text]) {
  const aggregateType = source.aggregateType;
  const result = testProjection(view(source)).applyEvent({ ...event, type: `${aggregateType}.counted.event`, aggregateType });
  assert.deepEqual(result.state, source === counter ? { total: 1, title: 'ok' } : { total: 0, title: 'OK' });
}

function unsafe(source: typeof counter | typeof text) {
  makeBase('late')
    .mirror(source)
    // @ts-expect-error A late factory must work for either source.
    .initialState(() => ({ total: 0 }));
  const mixed = createAggregate<{ total: number } | { title: string }, 'mixed'>('mixed', { total: 0 }).build();
  const locked = createProjection('locked', (): { total: 0 } => ({ total: 0 })).hooks({
    afterEach(state) {
      const zero: 0 = state.total;
    }
  });
  // @ts-expect-error The model can write total even though it is absent from one variant.
  locked.mirror(mixed);
}
