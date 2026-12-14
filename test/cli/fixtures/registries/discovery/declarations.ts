import { createAggregate } from '../../../../../packages/aggregate/src';
import {
  createProjection,
  type ProjectionBuilder,
  type ProjectionDefinition,
  type ProjectionStreamDefinition,
  type JoinStreamDefinition
} from '@redemeine/projection';

type ProjectionAggregateSource = Parameters<ProjectionBuilder<number>['from']>[0];

export const declaredAggregate = createAggregate('declarations', { enabled: true }).build();
export const declaredPublic = createProjection('declared-public', () => 1)
  .from(declaredAggregate, {})
  .build();
export const declaredJoined = createProjection('declared-joined', () => 'value')
  .from(declaredAggregate, {})
  .join({ aggregateType: 'other' }, {})
  .build();
export const declaredPublicCommit = createProjection('declared-public-commit', () => 1)
  .from(declaredAggregate, {})
  .deduplication({ strategy: 'own_record' })
  .buildCommitDefinition();
export const declaredJoinedCommit = createProjection('declared-joined-commit', () => 'value')
  .from(declaredAggregate, {})
  .join({ aggregateType: 'other' }, {})
  .deduplication({ strategy: 'own_record' })
  .buildCommitDefinition();

const publicSource: ProjectionAggregateSource = { aggregateType: 'source', pure: { eventProjectors: {} } };
const publicNarrow: ProjectionStreamDefinition<number>['aggregate'] = { aggregateType: 'public-narrow' };
const publicSubscription: ProjectionDefinition<number>['subscriptions'][number]['aggregate'] = { aggregateType: 'public-subscription' };
const joinedNarrow: JoinStreamDefinition<string>['aggregate'] = { aggregateType: 'joined-narrow' };
const joinedSubscription: ProjectionDefinition<string>['subscriptions'][number]['aggregate'] = { aggregateType: 'joined-subscription' };
export const declaredPublicSource = { ...declaredPublic, name: 'public-source' as const, fromStream: { aggregate: publicSource, handlers: {} } };
export const declaredPublicNarrow = {
  ...declaredPublic,
  name: 'public-narrow' as const,
  fromStream: { aggregate: publicNarrow, handlers: {} },
  subscriptions: [{ aggregate: publicSubscription, aggregateId: 'id' }]
};
export const declaredJoinedNarrowRoutes = {
  ...declaredJoined,
  name: 'joined-narrow-routes' as const,
  fromStream: { aggregate: joinedNarrow, handlers: {} },
  joinStreams: [{ aggregate: joinedNarrow, handlers: {} }],
  reverseSubscribeStreams: [{ aggregate: joinedNarrow, handlers: {} }],
  subscriptions: [{ aggregate: joinedSubscription, aggregateId: 'id' }]
};
