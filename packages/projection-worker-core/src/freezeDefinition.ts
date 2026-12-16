import type { JoinStreamDefinition } from '@redemeine/projection';
import type { ProjectionCommitDefinitionInput } from './commitRegistrationContracts';
import { snapshotCallbacks } from './snapshotCallbacks';

export function freezeDefinition<TState>(definition: ProjectionCommitDefinitionInput<TState>): ProjectionCommitDefinitionInput<TState> {
  const copyStream = ({ aggregate, handlers, candidateSelectors }: JoinStreamDefinition<TState>) =>
    Object.freeze({
      aggregate: Object.freeze({ ...aggregate }),
      handlers: snapshotCallbacks(handlers),
      ...(candidateSelectors ? { candidateSelectors: snapshotCallbacks(candidateSelectors) } : {})
    });
  const joinStreams = (definition.joinStreams ?? []).map(copyStream);
  const reverseSubscribeStreams = (definition.reverseSubscribeStreams ?? []).map(copyStream);
  const subscriptions = [...definition.subscriptions];
  Object.freeze(joinStreams);
  Object.freeze(reverseSubscribeStreams);
  Object.freeze(subscriptions);
  const deduplication = {
    ...definition.deduplication,
    ...('warnings' in definition.deduplication && definition.deduplication.warnings
      ? { warnings: Object.freeze({ ...definition.deduplication.warnings }) }
      : {})
  };
  const copy: ProjectionCommitDefinitionInput<TState> = {
    ...definition,
    fromStream: copyStream(definition.fromStream),
    joinStreams,
    reverseSubscribeStreams,
    subscriptions,
    deduplication: Object.freeze(deduplication),
    ...(definition.joinInitializers ? { joinInitializers: Object.freeze(definition.joinInitializers.map((value) => Object.freeze({ ...value }))) } : {}),
    ...(definition.hooks ? { hooks: Object.freeze({ ...definition.hooks }) } : {})
  };
  return Object.freeze(copy);
}
