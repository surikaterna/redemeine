import {
  type ProjectionGreenfieldCommitStore,
  type ProjectionSourceCommit,
  validateProjectionGreenfieldSourceCommit
} from '@redemeine/projection-runtime-core';
import { executeDefinition } from './greenfieldDefinitionTurn';
import type { DefinitionOutcome } from './greenfieldReservations';
import { type GreenfieldDefinition, planGreenfieldRouting } from './greenfieldRouting';

type Failure = Extract<DefinitionOutcome, { reason: string }>;

/** Only for a host reserving the entire key set before execution through the last retry.
 * The host must also prove physical independence and grant exclusive use of each context. */
export interface DirectDelivery {
  readonly keys: readonly string[];
  process(store: ProjectionGreenfieldCommitStore): Promise<(Failure & { replayRequired?: true }) | { status: 'completed' }>;
}

export function directPreparation(registry: readonly GreenfieldDefinition<unknown>[]) {
  // No speculative routing, even of earlier definitions, in a registry with opaque discovery.
  if (registry.some((entry) => entry.joins.size || entry.joinSeedReaders?.length || entry.projectionChanges || entry.progressPlacement !== 'in_document')) {
    return undefined;
  }
  return (input: ProjectionSourceCommit): DirectDelivery => {
    const validated = validateProjectionGreenfieldSourceCommit(input);
    if (!validated.valid) throw new Error(`Invalid source commit: ${validated.issues.join(', ')}`);
    const commit = validated.value;
    const keys = [`source:${commit.streamId}`];
    const prepared = registry.map((entry) => {
      const routing = planGreenfieldRouting(entry, commit);
      const request = routing.request;
      for (const id of request.targetDocumentIds) keys.push(JSON.stringify([request.projectionName, request.projectionGeneration, id]));
      Object.freeze(request.targetDocumentIds);
      Object.freeze(request.routedMemberships);
      Object.freeze(request);
      for (const route of routing.routes) {
        Object.freeze(route.candidates);
        Object.freeze(route);
      }
      Object.freeze(routing.routes);
      return { entry, routing: Object.freeze(routing) };
    });
    return {
      keys: Object.freeze(keys),
      async process(store) {
        for (const [index, { entry, routing }] of prepared.entries()) {
          const outcome = await executeDefinition(entry, store, commit, routing);
          if (outcome?.status === 'unresolved' && index + 1 < prepared.length) return { ...outcome, replayRequired: true };
          if (outcome && 'reason' in outcome) return outcome;
        }
        return { status: 'completed' };
      }
    };
  };
}
