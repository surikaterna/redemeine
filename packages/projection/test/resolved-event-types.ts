import { createAggregate, createEntity } from '@redemeine/aggregate';
import { createProjection, inherit, type ProjectionBuilder, type ProjectionCommitBuilder } from '../src';

const exact = {
  aggregateType: 'order',
  types: { events: { itemAdded: 'order.item_added.event' as const } },
  pure: { eventProjectors: { itemAdded: (_state: unknown, _event: { payload: { amount: number } }) => {} } }
};
const override = { ...exact, types: { events: { itemAdded: 'external.v2' as const } } };
const broad = createAggregate('order', {})
  .events({ itemAdded: () => {} })
  .build();

const counter = createAggregate('counter', { total: 0 })
  .events({ counted() {} })
  .build();
const unbound = createProjection('unbound');
unbound.mirror(counter).build().initialState('one').total.toFixed();
function wrap<T>(init: () => T): ProjectionBuilder<T> {
  return createProjection('generic', init);
}
function wrapCommit<T>(init: () => T): ProjectionCommitBuilder<T> {
  return createProjection('generic', init).deduplication({ strategy: 'own_record' });
}
function wrapCounter<T extends { total: number }>(init: () => T): ProjectionBuilder<T> {
  return createProjection('counter', init);
}
function wrapCounterCommit<T extends { total: number }>(init: () => T): ProjectionCommitBuilder<T> {
  return createProjection('counter', init).deduplication({ strategy: 'own_record' });
}
const unknownFactory: ProjectionBuilder<unknown> = wrap<unknown>(() => ({}));
// @ts-expect-error A bound builder cannot be relabeled as the factory-free stage.
const unsafeRebound: typeof unbound = unknownFactory;
// @ts-expect-error Bound unknown does not enable factory-free inference.
unknownFactory.mirror(counter);
// @ts-expect-error Same for an explicitly unknown commit builder.
wrapCommit<unknown>(() => ({})).mirror(counter);
wrapCounter(() => ({ total: 0, audit: '' }))
  .mirror(counter)
  .build()
  .initialState('one')
  .audit.toUpperCase();
wrapCounterCommit(() => ({ total: 0 }))
  .mirror(counter)
  .buildCommitDefinition()
  .initialState('one')
  .total.toFixed();

const text = createAggregate('text', { title: '' }).build();
function fromUnion(source: typeof counter | typeof text) {
  const inferred = createProjection('late').mirror(source);
  // @ts-expect-error A replacement factory must satisfy both possible sources.
  inferred.initialState(() => ({ total: 0 }));
  // @ts-expect-error Cannot erase the factory requirement by widening the handle.
  const widened: ProjectionBuilder<{ total: number } | { title: string }> = inferred;
  const committed = inferred.hooks({ afterEach() {} }).deduplication({ strategy: 'own_record' });
  // @ts-expect-error Even after other configuration, a text-only factory omits total.
  committed.initialState(() => ({ title: '' }));
  committed.initialState(() => ({ total: 0, title: '' })).buildCommitDefinition();
  // @ts-expect-error The text source requires title.
  createProjection('missing-source-branch', () => ({ total: 0 })).mirror(source);
  createProjection('both', () => ({ total: 0, title: '', audit: '' }))
    .mirror(source)
    .build()
    .initialState('one')
    .audit.toUpperCase();
}
type Status = { status: 'empty' } | { status: 'active'; count: number };
const statusFactory = (): Status => ({ status: 'empty' });
const orders = createAggregate<Status, 'orders'>('orders', statusFactory()).build();
// @ts-expect-error A model may leave the empty state.
createProjection('only-empty', (): { status: 'empty' } => ({ status: 'empty' })).mirror(orders);
createProjection('same', statusFactory).mirror(orders).build();
createProjection('twice').mirror(orders).initialState(statusFactory).mirror(orders).build();
createProjection('extra', (id): Status & { audit: string } => ({ ...statusFactory(), audit: id }))
  .mirror(orders)
  .build()
  .initialState('x')
  .audit.toUpperCase();
const mixed = createAggregate<{ title: string } | { total: number }, 'mixed'>('mixed', { total: 0 }).build();
const narrow = createProjection('narrow', (): { total: 0 } => ({ total: 0 })).hooks({
  afterEach(state) {
    const zero: 0 = state.total;
  }
});
// @ts-expect-error A write to a branch-only field can invalidate the hook.
narrow.mirror(mixed);
type Locked = { locked: true; total: 0 } | { locked: false; total: number };
const locked = createProjection('locked', (id): Locked => (id ? { locked: true, total: 0 } : { locked: false, total: 1 })).hooks({
  afterEach(state) {
    if (state.locked) {
      const only: 0 = state.total;
    }
  }
});
// @ts-expect-error An inherited write would invalidate the locked branch.
locked.mirror(counter);
type Logged = { logged: true; total: number; audit: string } | { logged: false; total: number };
createProjection('logged', (id): Logged => (id ? { logged: true, total: 0, audit: id } : { logged: false, total: 1 }))
  .mirror(counter)
  .hooks({
    afterEach(state) {
      if (state.logged) state.audit = state.total.toFixed();
    }
  });
createProjection('untyped-hook')
  .hooks({
    // @ts-expect-error A hook before state inference must accept unknown.
    afterEach(state: { unrelated: string }) {
      state.unrelated.toLowerCase();
    }
  })
  .mirror(counter);
const extended = createProjection('extended', () => ({ total: 0, audit: '' }))
  .hooks({
    afterEach(state) {
      state.audit = state.total.toFixed();
    }
  })
  .deduplication({ strategy: 'own_record' })
  .mirror(counter, {
    counted(state) {
      state.audit = 'counted';
    }
  })
  .buildCommitDefinition();
extended.initialState('one').audit.toUpperCase();
createProjection('explicit')
  .initialState(() => ({ total: 0, audit: '' }))
  .mirror(counter)
  .build()
  .initialState('one')
  .audit.toUpperCase();
createProjection('implicit')
  .identity(() => 'one')
  .deduplication({ strategy: 'own_record' })
  .mirror(counter)
  .build()
  .initialState('one')
  .total.toFixed();
// @ts-expect-error A supplied factory cannot be replaced by aggregate inference.
createProjection('missing', () => ({ audit: '' })).mirror(counter);
// @ts-expect-error Unknown factory output is not an absent factory.
createProjection('unknown', (): unknown => ({})).mirror(counter);
createProjection('wrong')
  .initialState(() => ({ total: '' }))
  // @ts-expect-error A fluent factory also binds the state.
  .mirror(counter);
// @ts-expect-error A mixed factory must be compatible on every branch.
createProjection('union', (id) => (id ? { total: 1 } : { total: '' })).mirror(counter);
createProjection('narrow', () => ({ total: 0 as const }))
  .hooks({
    afterEach(state) {
      const zero: 0 = state.total;
    }
  })
  // @ts-expect-error An inherited write can violate the hook's literal assumption.
  .mirror(counter);
createProjection('second')
  .mirror(counter)
  .hooks({
    afterEach(state) {
      state.total++;
    }
  })
  // @ts-expect-error A second mirror retains the first mirror's state and hooks.
  .mirror(createAggregate('other', { total: '' }).build());

const mountedRow = createEntity<{ id: string; count: number }, 'row'>('row')
  .events({
    changed(state, event: { payload: { amount: number } }) {
      state.count += event.payload.amount;
    }
  })
  .build();
const mounted = createAggregate('store', { total: 0, rows: [{ id: 'a', count: 0 }], byKey: { a: { id: 'a', count: 0 } } })
  .events({
    changed(state, event: { payload: { title: string } }) {
      state.total += event.payload.title.length;
    }
  })
  .entityList('rows', mountedRow)
  .entityMap('byKey', mountedRow)
  .valueObject('details')
  .build();

createProjection('mounted').mirror(mounted, {
  'rows:changed': (state, event) => {
    state.rows[0]!.count += event.payload.amount;
    // @ts-expect-error Root fields are not mounted payload fields.
    event.payload.title;
    // @ts-expect-error Aggregate state is inferred, not any.
    state.total = 'invalid';
  },
  'byKey:changed': inherit.extend((state, event) => {
    state.byKey.a.count += event.payload.amount;
    // @ts-expect-error Map-mounted payloads are not widened for inherit.extend.
    event.payload.missing;
  }),
  changed: (state, event) => {
    state.total += event.payload.title.length;
    // @ts-expect-error Root shorthand keeps its original payload, not the entity payload.
    event.payload.amount;
  }
});
createProjection('unknown-event').mirror(mounted, {
  // @ts-expect-error Unknown mounted event keys are rejected.
  'rows:missing': () => {}
});
createProjection('value-object').mirror(mounted, {
  // @ts-expect-error Value objects do not declare entity event handlers.
  'details:changed': () => {}
});
createProjection('wrong-payload').mirror(mounted, {
  // @ts-expect-error Mounted overrides must accept the declared entity payload.
  'rows:changed': (_state, _event: { payload: { amount: string } }) => {}
});
const onlyMounted = createAggregate('store', { rows: [{ id: 'a', count: 0 }] })
  .entityList('rows', mountedRow)
  .build();
createProjection('no-new-shorthand').mirror(onlyMounted, {
  // @ts-expect-error Only scoped direct mounted aliases are added to the typed surface.
  changed: () => {}
});

createProjection('types', () => ({ total: 0 }))
  .from(exact, {
    itemAdded: (state, event) => {
      const name: 'order.item_added.event' = event.type;
      // @ts-expect-error Authored camelCase is not the resolved wire name.
      const old: 'order.itemAdded.event' = event.type;
      state.total += event.payload.amount;
      void [name, old];
    }
  })
  .join(override, {
    itemAdded: (_state, event) => {
      const name: 'external.v2' = event.type;
      // @ts-expect-error Explicit overrides must not imply a default wire name.
      const wrong: 'order.item_added.event' = event.type;
      void [name, wrong];
    }
  });
createProjection('broad', () => ({})).from(broad, {
  itemAdded: (_state, event) => {
    const actual: string = event.type;
    // @ts-expect-error The aggregate currently exposes a broad name map, not literal precision.
    const invented: 'order.itemAdded.event' = event.type;
    void [actual, invented];
  }
});
const joined = createAggregate('joined', { amount: 0 })
  .events({
    moved: (state, event: { payload: { destination: string } }) => {
      state.amount += event.payload.destination.length;
    },
    ignored: () => {}
  })
  .build();

const publicRight = createProjection('right', () => ({}));
publicRight.join(joined, { moved: () => {} }).joinRight(joined, {
  moved: (event) => {
    const destination: string = event.payload.destination;
    // @ts-expect-error Payload narrows to the selected event.
    void event.payload.typo;
    return [destination];
  }
});
// @ts-expect-error Selector keys are aggregate event keys, not arbitrary strings.
publicRight.joinRight(joined, { mvoved: () => 'target' });
// @ts-expect-error Selectors cannot return numbers.
publicRight.joinRight(joined, { moved: () => [123] });
// @ts-expect-error Selectors cannot receive a context.
publicRight.joinRight(joined, { moved: (_event, ctx: object) => String(ctx) });

const overrideRight = createProjection('right', () => ({}));
overrideRight.joinRight(override, {
  itemAdded: (event) => {
    const wireName: 'external.v2' = event.type;
    const amount: number = event.payload.amount;
    void [wireName, amount];
    return null;
  }
});
// @ts-expect-error Selectors use local keys, not overridden wire names.
overrideRight.joinRight(override, { 'external.v2': () => 'target' });
// @ts-expect-error Asynchronous selectors are not supported.
overrideRight.joinRight(override, { itemAdded: async () => 'target' });
