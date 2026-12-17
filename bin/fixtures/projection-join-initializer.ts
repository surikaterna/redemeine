import {
  createProjection,
  joinInitializer,
  type JoinSeed,
  type JoinSeedProvenance,
  type ProjectionCommitDefinition as PublicCommitDefinition,
  type ProjectionContext as PublicContext
} from '@redemeine/projection';
import type { Draft } from 'immer';
import {
  bindJoinSeedReader,
  createGreenfieldProjectionCommitCoordinator,
  type GreenfieldProjectionCommitCoordinatorOptions
} from '@redemeine/projection-worker-core';

const Order = { aggregateType: 'Order' as const, initialState: { inventory: { counts: [1] } }, pure: { eventProjectors: { changed: () => {} } } };
const Other = { ...Order, aggregateType: 'Other' as const };
const Sailing = { ...Order, aggregateType: 'Sailing' as const };
const OrderProjection = createProjection('OrderProjection', () => ({ summary: { totals: [1] } }))
  .from(Order, {})
  .build();
type Booking = { readonly metric: readonly number[] };
const target = (): Booking => ({ metric: [] });
const publicSnapshot = joinInitializer(Order, { from: 'snapshot' });
const publicView = joinInitializer(Order, { from: 'projection', projection: OrderProjection });
const forwardCall: Parameters<PublicContext['subscribeTo']> = [{ aggregateType: 'Order' }, '42'];
const initializeCall: Parameters<PublicContext['subscribeTo']> = [publicView, '42'];

// @ts-expect-error A binding retains the distinguishable aggregate type and cannot be rebound to Other.
const wrongSource: JoinSeed<typeof Other, typeof Order.initialState> = publicSnapshot;
// @ts-expect-error The initializer is not itself an aggregate and cannot be used as a join event source.
createProjection('wrong-source', target).from(Sailing, {}).join(publicView, {});

const publicAggregate: PublicCommitDefinition<Booking> = createProjection('public-snapshot', target)
  .deduplication({ strategy: 'in_document' })
  .from(Sailing, {
    changed(_draft, e, ctx) {
      ctx.subscribeTo(publicSnapshot, e.aggregateId);
    }
  })
  .join(Order, {
    changed(_draft, e, ctx) {
      ctx.unsubscribeFrom(Order, e.aggregateId);
    }
  })
  .onJoinInitialize(publicSnapshot, (draft, seed) => {
    const actual: Draft<Booking> = draft;
    actual.metric.push(seed.inventory.counts[0]!);
    // @ts-expect-error Not the projection seed shape.
    void seed.summary;
    // @ts-expect-error The seed is recursively readonly.
    seed.inventory.counts.push(2);
  })
  .build();

const publicProjection: PublicCommitDefinition<Booking> = createProjection('public-projection', target)
  .from(Sailing, {
    changed(_draft, e, ctx) {
      ctx.subscribeTo(Order, e.aggregateId);
    }
  })
  .join(Order, {
    changed(_draft, e, ctx) {
      ctx.subscribeTo(publicView, e.aggregateId);
    }
  })
  .onJoinInitialize(publicView, (draft, seed) => {
    draft.metric.push(seed.summary.totals[0]!);
    // @ts-expect-error Not aggregate snapshot state.
    void seed.inventory;
    // @ts-expect-error Nested source lists are readonly.
    seed.summary.totals[0] = 4;
  })
  .deduplication({ strategy: 'own_record' })
  .build();

type Options = GreenfieldProjectionCommitCoordinatorOptions<[Booking, Booking]>;
const registry: Options['definitions'] = [
  {
    generation: 'view',
    definition: publicProjection,
    joinSeedReaders: [bindJoinSeedReader(publicView, { seedGeneration: 'view-v1', policy: 'proven', readOne: async () => null })]
  },
  {
    generation: 'snapshot',
    definition: publicAggregate,
    joinSeedReaders: [bindJoinSeedReader(publicSnapshot, { seedGeneration: 'snapshot-v1', policy: 'proven', readOne: async () => null })]
  }
];
const initializeCoordinator = (store: Options['store']) => createGreenfieldProjectionCommitCoordinator({ store, definitions: registry });
declare const provenance: JoinSeedProvenance;
bindJoinSeedReader(publicSnapshot, {
  seedGeneration: 'snapshot-v1',
  policy: 'proven',
  // @ts-expect-error A projection-shaped value cannot be returned from a snapshot reader.
  async readOne() {
    return { state: { summary: { totals: [1] } }, provenance };
  }
});
bindJoinSeedReader(publicSnapshot, {
  seedGeneration: 'snapshot-v1',
  policy: 'proven',
  // @ts-expect-error Correct snapshot state still requires complete provenance.
  readOne: async () => ({ state: Order.initialState, provenance: {} })
});

// @ts-expect-error A join initializer cannot return a promise.
createProjection('async', target).onJoinInitialize(publicView, async () => {});
// @ts-expect-error The removed third-argument form is not public API.
const old = (ctx: import('@redemeine/projection').ProjectionContext) => ctx.subscribeTo(Order, 'id', { initialize: publicView });
const fake = (ctx: import('@redemeine/projection').ProjectionContext) =>
  ctx.subscribeTo(
    // @ts-expect-error A lookalike without the binding's type evidence is not valid.
    {
      kind: 'join-seed-v1',
      sourceAggregateType: 'Order',
      from: 'snapshot',
      seedName: 'Order'
    },
    'id'
  );

void [publicAggregate, publicProjection, forwardCall, initializeCall, initializeCoordinator];
