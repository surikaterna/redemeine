import type { GreenfieldProjectionRegistration } from '@redemeine/projection-transport/greenfield';

type OrderSummary = { amendments: number };
type SailingManifest = { id: string; orderIds: string[] };
const order = { aggregateType: 'Order' };

const orders: GreenfieldProjectionRegistration<OrderSummary> = {
  generation: 'v1',
  viewCollection: 'order_summaries',
  definition: {
    name: 'orderSummary',
    subscriptions: [],
    deduplication: { strategy: 'in_document' },
    identity: (event) => event.aggregateId,
    initialState: () => ({ amendments: 0 }),
    fromStream: {
      aggregate: order,
      handlers: {
        amended: (state) => {
          state.amendments++;
        }
      }
    }
  }
};

function sailingIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string')) throw new Error('Expected sailing IDs.');
  return value;
}

const sailings: GreenfieldProjectionRegistration<SailingManifest> = {
  generation: 'v1',
  viewCollection: 'sailing_manifests',
  definition: {
    name: 'sailingManifest',
    subscriptions: [],
    deduplication: { strategy: 'in_document' },
    identity: (event) => event.aggregateId,
    initialState: (id) => ({ id, orderIds: [] }),
    fromStream: {
      aggregate: { aggregateType: 'Sailing' },
      handlers: { scheduled: () => {} }
    },
    joinStreams: [
      {
        aggregate: order,
        candidateSelectors: { amended: (event) => sailingIds(event.payload.sailingIds) },
        handlers: {
          amended(draft, event, context) {
            if (sailingIds(event.payload.sailingIds).includes(draft.id)) {
              if (!draft.orderIds.includes(event.aggregateId)) draft.orderIds.push(event.aggregateId);
              context.subscribeTo(order, event.aggregateId);
            } else {
              draft.orderIds = draft.orderIds.filter((id) => id !== event.aggregateId);
              context.unsubscribeFrom(order, event.aggregateId);
            }
          }
        }
      }
    ]
  }
};

export const definitions = [orders, sailings] as const;
