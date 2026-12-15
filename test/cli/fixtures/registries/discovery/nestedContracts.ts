import { account, publicView, joinedView } from './mixed';
import type { AggregateDefinition, JoinStreamDefinition, ProjectionBuilder, ProjectionStreamDefinition } from '@redemeine/projection';

type ProjectionAggregateSource = Parameters<ProjectionBuilder<number>['from']>[0];

export const badCreators = { ...account, eventCreators: { wrong: () => 123 }, aggregateType: 'bad-creators' as const };
export const badCreatorPayload = {
  ...account,
  eventCreators: { added: () => ({ type: 'added', payload: 'wrong' }) },
  aggregateType: 'bad-creator-payload' as const
};
export const badCommandCreators = { ...account, commandCreators: { wrong: () => 123 }, aggregateType: 'bad-command-creators' as const };
export const badMissingCreators = { ...account, eventCreators: {}, aggregateType: 'bad-missing-creators' as const };
export const badUnresolvedCreator = {
  ...account,
  eventCreators: { added: () => ({ type: 'added', payload: undefined as unknown }) },
  aggregateType: 'bad-unresolved-creator' as const
};
export const badStream = { ...publicView, fromStream: { aggregate: { aggregateType: 'fake' }, handlers: {} } };
export const badSubscriptions = { ...publicView, subscriptions: [{ aggregate: { aggregateType: 'fake' }, aggregateId: 'id' }] };
export const badJoinedStream = { ...joinedView, fromStream: { aggregate: { aggregateType: 'fake' }, handlers: {} } };
export const badJoinedSubscriptions = { ...joinedView, subscriptions: [{ aggregate: { aggregateType: 'fake' }, aggregateId: 'id' }] };
export const badNestedBuiltStream = { ...publicView, fromStream: { aggregate: badCreators, handlers: {} } };
export const badNestedBuiltSubscriptions = { ...publicView, subscriptions: [{ aggregate: badCreatorPayload, aggregateId: 'id' }] };

const minimal: Pick<AggregateDefinition<number, {}>, 'aggregateType'> = { aggregateType: 'fake' };
const noPure: Omit<AggregateDefinition<number, {}>, 'pure'> = { aggregateType: 'fake', initialState: 0 };
const noState: Omit<AggregateDefinition<number, {}>, 'initialState'> = { aggregateType: 'fake', pure: { eventProjectors: {} } };
const noProjectors: Omit<AggregateDefinition<number, {}>, 'pure'> & { pure: {} } = { aggregateType: 'fake', initialState: 0, pure: {} };
export const badJoinedPick = { ...joinedView, fromStream: { aggregate: minimal, handlers: {} } };
export const badJoinedOmitPure = { ...joinedView, fromStream: { aggregate: noPure, handlers: {} } };
export const badJoinedOmitState = { ...joinedView, fromStream: { aggregate: noState, handlers: {} } };
export const badJoinedMissingProjectors = { ...joinedView, fromStream: { aggregate: noProjectors, handlers: {} } };

const narrowJoin: JoinStreamDefinition<number>['aggregate'] = { aggregateType: 'join' };
const narrowPublic: ProjectionStreamDefinition<number>['aggregate'] = { aggregateType: 'public' };
const noSourceProjectors: Pick<ProjectionAggregateSource, 'aggregateType'> = { aggregateType: 'source' };
export const badJoinHandlers = { ...joinedView, joinStreams: [{ aggregate: narrowJoin, handlers: { added: 0 } }] };
export const badJoinedErasedPrimary = { ...joinedView, fromStream: { aggregate: { ...narrowPublic, aggregateType: 0 }, handlers: {} } };
export const badPublicPickSource = { ...publicView, fromStream: { aggregate: noSourceProjectors, handlers: {} } };
