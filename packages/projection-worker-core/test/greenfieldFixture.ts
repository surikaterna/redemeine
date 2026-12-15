import { expect, jest } from '@jest/globals';
import type { JoinStreamDefinition, ProjectionDefinition } from '@redemeine/projection';
import type {
  ProjectionGreenfieldProgressPlacement,
  ProjectionJsonObject,
  ProjectionSourceCommit,
  ProjectionSourceEvent
} from '@redemeine/projection-runtime-core';
import { InMemoryGreenfieldProjectionStore, type InMemoryGreenfieldProjectionStoreOptions } from '../../projection-runtime-store-inmemory/src';
import { createGreenfieldProjectionCommitCoordinator, type GreenfieldProjectionCommitRegistration } from '../src';

export const scope = { projectionName: 'sailing_overview', projectionGeneration: 'v1' };
export const Order = { aggregateType: 'Order' };
export const Port = { aggregateType: 'Port' };
export const orderBinding = { ...Order, aggregateId: 'Order42' };
export const portBinding = { ...Port, aggregateId: 'Port9' };

export function uuid(i: number): string {
  return `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
}

export const orderSource = uuid(1);
export const sailingSource = uuid(2);
export const portSource = uuid(3);

let id = 100;
export function turn(
  streamId: string,
  commitSequence: number,
  aggregateType: string,
  aggregateId: string,
  ...events: readonly [type: string, payload?: ProjectionJsonObject][]
): ProjectionSourceCommit {
  return {
    streamId,
    commitSequence,
    commitId: uuid(id++),
    events: events.map(([type, payload], eventIndex) => ({
      eventId: uuid(id++),
      eventIndex,
      streamVersion: eventIndex + 15,
      aggregateType,
      aggregateId,
      type,
      payload: payload ?? {},
      timestamp: '2026-12-02T00:00:00.000Z'
    })) as unknown as readonly [ProjectionSourceEvent, ...ProjectionSourceEvent[]]
  };
}

export type State = { id: string; count: number; attached?: boolean } | null;
export type Placement = ProjectionGreenfieldProgressPlacement;
export const placements = [
  ['in_document', false],
  ['in_document', true],
  ['own_record', false],
  ['own_record', true]
] as const;

export function register(
  progressPlacement: Placement,
  history: boolean,
  joins: JoinStreamDefinition<State>[] = []
): GreenfieldProjectionCommitRegistration<State> {
  return {
    generation: scope.projectionGeneration,
    ...(history ? { projectionChanges: 'changes' } : {}),
    definition: {
      name: scope.projectionName,
      subscriptions: [],
      deduplication: { strategy: progressPlacement },
      initialState: (id) => ({ id, count: 0 }),
      identity: ({ payload }) => payload.target as string | string[],
      fromStream: {
        aggregate: { aggregateType: 'Sailing' },
        handlers: {
          bump(draft) {
            if (draft) draft.count++;
          },
          attach(_draft, event, context) {
            if (event.payload.order) context.subscribeTo(Order, orderBinding.aggregateId);
            if (event.payload.port) context.subscribeTo(Port, portBinding.aggregateId);
          },
          detach(_draft, event, context) {
            if (event.payload.order) context.unsubscribeFrom(Order, orderBinding.aggregateId);
            if (event.payload.port) context.unsubscribeFrom(Port, portBinding.aggregateId);
          },
          invalid(draft, _event, context) {
            if (draft) draft.count++;
            context.subscribeTo({ aggregateType: 'unregistered' }, 'unknown');
          }
        }
      },
      joinStreams: joins
    }
  };
}

export function seed(...ids: string[]): NonNullable<InMemoryGreenfieldProjectionStoreOptions['views']> {
  return ids.map((id) => ({ ...scope, targetDocumentId: id, state: { id, count: 0 } }));
}

export function fixture(
  progressPlacement: Placement,
  registration: GreenfieldProjectionCommitRegistration<State>,
  options: InMemoryGreenfieldProjectionStoreOptions = {},
  definitions = [registration]
) {
  const store = new InMemoryGreenfieldProjectionStore(options);
  const commit = store.commitProjectionSourceCommit.bind(store);
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  const load = jest.spyOn(store, 'loadProjectionSourceCommitSnapshot');
  const { process } = createGreenfieldProjectionCommitCoordinator({ store, definitions });
  return {
    store,
    write,
    load,
    process,
    commit,
    async completed(input: ProjectionSourceCommit) {
      expect(await process(input)).toMatchObject({ status: 'completed', processedSequences: [input.commitSequence] });
    },
    target: (id: string, sourceId = orderSource, generation = scope.projectionGeneration) =>
      store.inspectTarget({ ...scope, projectionGeneration: generation, sourceId, progressPlacement }, id),
    members: (binding = orderBinding) => store.inspectMembers(scope, binding)
  };
}

export const direct = (sequence: number, target: string | string[], streamId = sailingSource) =>
  turn(streamId, sequence, 'Sailing', 'Sailing1', ['bump', { target }]);

export const edit = (sequence: number, type: 'attach' | 'detach', target: string, selection = { order: true, port: false }) =>
  turn(sailingSource, sequence, 'Sailing', 'Sailing1', [type, { target, ...selection }]);

export async function applyTurns<T>(definition: ProjectionDefinition<T>, target: string, ...inputs: ProjectionSourceCommit[]) {
  const store = new InMemoryGreenfieldProjectionStore();
  const { process } = createGreenfieldProjectionCommitCoordinator({
    store,
    definitions: [{ generation: 'v1', definition: { ...definition, deduplication: { strategy: 'in_document' } } }]
  });
  for (const input of inputs) expect(await process(input)).toMatchObject({ status: 'completed' });
  return store.readView({ projectionName: definition.name, projectionGeneration: 'v1' }, target);
}
