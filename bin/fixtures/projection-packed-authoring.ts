import * as projection from '@redemeine/projection';
import * as seedContract from '@redemeine/projection/seed-contract';

type Board = { count: number };
type AttachEvent = { payload: { amount: number } };
const board = {
  aggregateType: 'Board' as const,
  initialState: { count: 0 },
  pure: { eventProjectors: { attach: (_draft: Board, _event: AttachEvent) => {} } },
  applyToDraft(draft: Board, event: AttachEvent) {
    draft.count += event.payload.amount;
  }
};
export const order = {
  aggregateType: 'Order' as const,
  initialState: { inventory: [0] },
  pure: { eventProjectors: {} }
};
export const port = { ...order, aggregateType: 'Port' as const };
const vessel = { ...order, aggregateType: 'Vessel' as const };
export const sourceView = projection
  .createProjection('port-total', () => ({ total: 0 }))
  .from(port, {})
  .build();
export const snapshot = projection.joinInitializer(order, { from: 'snapshot' });
export const named = projection.joinInitializer(port, { from: 'projection', projection: sourceView });

export function authored(strategy: 'in_document' | 'own_record') {
  const definition = projection
    .createProjection('board')
    .mirror(board, {
      attach: projection.inherit.extend((draft, event, context) => {
        draft.count += event.payload.amount;
        context.subscribeTo(snapshot, 'order-1');
        context.subscribeTo(named, 'port-1');
        context.subscribeTo(vessel, 'vessel-1');
      })
    })
    .join(order, {})
    .join(port, {})
    .join(vessel, {})
    .onJoinInitialize(snapshot, (draft, seed) => {
      draft.count += seed.inventory[0]!;
    })
    .onJoinInitialize(named, (draft, seed) => {
      draft.count += seed.total;
    })
    .deduplication({ strategy })
    .build();
  seedContract.validateJoinInitializers(definition.joinInitializers ?? [], board.aggregateType, definition.joinStreams ?? [], definition.deduplication);
  return definition;
}

export function verifyStandalone(): void {
  const definition = authored('in_document');
  const first = definition.initialState('one');
  const second = definition.initialState('one');
  if (
    !seedContract.isJoinSeedBinding(snapshot) ||
    definition.joinInitializers?.[0]?.binding !== snapshot ||
    definition.joinInitializers?.[1]?.binding !== named ||
    first === second
  ) {
    throw new Error('Packed authoring changed seed identity or mirror initial state isolation.');
  }
}
