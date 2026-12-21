import { randomUUID } from 'node:crypto';
import {
  type ProjectionJsonObject,
  type ProjectionQueueRegistryManifest,
  type ProjectionSourceCommit,
  type ProjectionSourceCommitStorePort
} from '@redemeine/projection-runtime-core';

export const orderId = 'order-42';
export type State = { id: string; visits: string[] };
export const path = { aggregateType: 'Order', aggregateId: orderId };
export const joinedFixtureScope = { projectionName: 'boards', projectionGeneration: 'set-generation' } as const;

export const routed = 'custom.order.route';
export function turn(
  source: string,
  sequence: number,
  id: string,
  events: readonly [string, ProjectionJsonObject?][],
  aggregateType = 'Order'
): ProjectionSourceCommit {
  return {
    streamId: source,
    commitId: randomUUID(),
    commitSequence: sequence,
    events: events.map(([type, payload], eventIndex) => ({
      eventId: randomUUID(),
      eventIndex,
      streamVersion: sequence * 100 + eventIndex,
      aggregateType,
      aggregateId: id,
      type,
      payload: payload ?? {},
      timestamp: '2026-11-19T00:00:00.000Z'
    })) as unknown as ProjectionSourceCommit['events']
  };
}

const hash = `sha256:${'b'.repeat(64)}` as const;
export function manifest(queueId = 'join-set', sourceStartAnchors: Readonly<Record<string, number>> = {}): ProjectionQueueRegistryManifest {
  return {
    version: 1,
    queueId,
    manifestId: hash,
    registryGeneration: 'set-generation',
    identity: { version: 1, normalizedDefinitionRegistryDigest: hash, normalizedRuntimeConfigurationDigest: hash, executableCodeArtifactDigest: hash },
    definitions: [
      {
        projectionName: 'boards',
        generation: 'set-generation',
        joined: true,
        joinMembership: 'set-v1',
        sourceSelectors: ['Order', 'Board'],
        definitionHash: hash,
        projectionChanges: 'join-changes'
      }
    ],
    sourceStartAnchors
  };
}

export function snapshot(store: ProjectionSourceCommitStorePort<State>, sourceId: string, targetDocumentIds: readonly string[] = [], links = [path]) {
  return store.loadProjectionSourceCommitSnapshot({
    projectionName: 'boards',
    projectionGeneration: 'set-generation',
    joinMembership: 'set-v1',
    targetDocumentIds,
    links,
    progressStrategy: 'own_record',
    sourceId
  });
}
