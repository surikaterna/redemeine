import type { ProjectionCommitDefinition } from '@redemeine/projection-runtime-core';
export const JOINED_NAME = 'joined-own';
export const JOINED_GENERATION = 'v1';
export const JOINED_TARGET = 'Joined:one';
export const JOINED_AGGREGATE_TYPE = 'Customer';
export const JOINED_AGGREGATE_ID = 'customer-17';
export const JOINED_SEQUENCE = 4;
export const joinedCollections = {
  documents: 'joined_manual_documents',
  links: 'joined_manual_links',
  dedupe: 'joined_manual_dedupe'
} as const;

export interface JoinedState {
  count: number;
  seen: number[];
}

export function joinedDefinition() {
  const rootAggregate = { aggregateType: 'Root', initialState: {}, pure: { eventProjectors: {} } };
  return {
    generation: JOINED_GENERATION,
    definition: {
      name: JOINED_NAME,
      fromStream: { aggregate: rootAggregate, handlers: {} },
      joinStreams: [
        {
          aggregate: { aggregateType: JOINED_AGGREGATE_TYPE },
          handlers: {
            Changed(state, event) {
              state.count += Number(event.payload.amount);
              state.seen.push(Number(event.payload.amount));
            }
          }
        }
      ],
      initialState: () => ({ count: 0, seen: [] }),
      identity: () => JOINED_TARGET,
      subscriptions: [],
      deduplication: { strategy: 'own_record' }
    } satisfies ProjectionCommitDefinition<JoinedState>
  };
}
