import { createAggregate, createEntity, namingStrategies } from '@redemeine/aggregate';
import type { Event } from '../../kernel/src';
import { createProjection, type ProjectionContext } from '../src';
import { ProjectionDaemon, type ProjectionEvent } from '../../projection-runtime-core/src';
import { InMemoryProjectionStore } from '../../projection-runtime-store-inmemory/src';

type State = { total: number };

function aggregate(name: string, mode: string) {
  const builder = createAggregate(name, { total: 0 })
    .events({
      itemAdded: (state, event: Event<{ amount: number }>) => {
        state.total += event.payload.amount;
      }
    })
    .commands((emit) => ({ add: (_state, amount: number) => emit.itemAdded({ amount }) }));
  if (mode === 'targeted') return builder.naming(namingStrategies.targeted).build();
  if (mode === 'override') return builder.overrideEventNames({ itemAdded: `${name}.external.v2.event` }).build();
  if (mode === 'scoped-custom') return builder.naming({ event: (name, key) => `${name}.lines.${key}.event` }).build();
  return builder.build();
}

function fixture(mode: string) {
  const source = aggregate('order', mode);
  const joined = aggregate('customer', mode);
  const fromHandlers = {
    itemAdded: (state: State, event: { payload: unknown }, context: ProjectionContext) => {
      state.total += amount(event.payload);
      context.subscribeTo(joined, 'customer-1');
    }
  };
  const joinHandlers = {
    itemAdded: (state: State, event: { payload: unknown }) => {
      state.total += amount(event.payload);
    }
  };
  const projection = createProjection('resolved-names', () => ({ total: 0 }))
    .from(source, fromHandlers)
    .join(joined, joinHandlers)
    .build();
  const events = [source, joined].map((definition, index) =>
    projectionEvent(
      definition.process(definition.initialState, definition.commandCreators.add(index + 2))[0]!,
      definition.aggregateType,
      index === 0 ? 'order-1' : 'customer-1',
      index + 1
    )
  );
  return { projection, events };
}

function projectionEvent(event: Event, aggregateType: string, aggregateId: string, sequence: number): ProjectionEvent {
  const payload = event.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Expected object fixture payload');
  return { ...event, payload: Object.fromEntries(Object.entries(payload)), aggregateType, aggregateId, sequence, timestamp: '2026-10-13T00:00:00Z' };
}

function amount(payload: unknown): number {
  if (!payload || typeof payload !== 'object' || !('amount' in payload)) throw new Error('Missing amount');
  return Number(payload.amount);
}

describe('resolved names from the public builder', () => {
  test.each(['default', 'targeted', 'override', 'scoped-custom'])('daemon applies from and join: %s', async (mode) => {
    const { projection, events } = fixture(mode);
    const store = new InMemoryProjectionStore<State>();
    const daemon = new ProjectionDaemon({
      projection,
      store,
      subscription: {
        poll: async () => ({ events, nextCursor: { sequence: 2 } })
      }
    });
    await daemon.processBatch();
    expect(await store.load('order-1')).toEqual({ total: 5 });
  });
});

test.each([false, true])('daemon rejects raw joined selectors without set mode (populated=%s)', (populated) => {
  const { projection } = fixture('default');
  const candidateSelectors: Record<string, () => string> = populated ? { itemAdded: () => 'order-1' } : {};
  const raw = { ...projection, joinStreams: [{ ...projection.joinStreams![0]!, candidateSelectors }] };
  expect(raw).not.toHaveProperty('joinMembership');
  expect(() => new ProjectionDaemon({ projection: raw, store: new InMemoryProjectionStore<State>() })).toThrow(
    '.joinRight() requires the native source-commit coordinator.'
  );
});

test('dispatches mounted aliases by the wire name', async () => {
  const line = createEntity<{ id: string; qty: number }, 'line'>('line')
    .events({
      qtyUpdated: (state, event: Event<{ id: string; qty: number }>) => {
        state.qty = event.payload.qty;
      }
    })
    .commands((emit) => ({ update: (_state, payload: { id: string; qty: number }) => emit.qtyUpdated(payload) }))
    .build();
  const source = createAggregate('order', { lines: [{ id: 'l1', qty: 0 }] })
    .entityList('lines', line)
    .events({})
    .commands(() => ({}))
    .build();
  const emitted = source.process(source.initialState, source.commandCreators.linesUpdate({ id: 'l1', qty: 7 }))[0]!;
  expect(emitted.type).toBe('order.line.qty_updated.event');
  const definition = createProjection('mounted', () => ({ total: 0 }))
    .from(source, { 'lines:qtyUpdated': (state, event) => { state.total += event.payload.qty; } })
    .build();
  const store = new InMemoryProjectionStore<State>();
  const daemon = new ProjectionDaemon({
    projection: definition,
    store,
    subscription: { poll: async () => ({ events: [projectionEvent(emitted, 'order', 'one', 1)], nextCursor: { sequence: 1 } }) }
  });
  await daemon.processBatch();
  expect(await store.load('one')).toEqual({ total: 7 });
});

test('rejects ambiguous resolved names instead of overwriting a handler', () => {
  const source = {
    aggregateType: 'order',
    pure: {
      eventProjectors: {
        first: (_state: unknown, _event: { payload: number }) => {},
        second: (_state: unknown, _event: { payload: number }) => {}
      }
    },
    types: { events: { first: 'order.same.event', second: 'order.same.event' } }
  };
  expect(() => createProjection('collision', () => ({ total: 0 })).from(source, { first() {}, second() {} }))
    .toThrow('Ambiguous projection event handler');
});
