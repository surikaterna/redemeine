import {
  type ProjectionGreenfieldCommitPlan,
  type ProjectionGreenfieldCommitStore,
  ProjectionGreenfieldSnapshotError,
  requestGreenfieldViewEdits,
  type ProjectionSourceCommit
} from '@redemeine/projection-runtime-core';
import { GreenfieldProcessingError, reduceGreenfieldCommit } from './greenfieldReducer';
import type { DefinitionOutcome, GreenfieldReservations } from './greenfieldReservations';
import { type GreenfieldDefinition, planGreenfieldRouting } from './greenfieldRouting';
import { GreenfieldSeedObservation } from './greenfieldSeedObservation';
import { JoinSeedTurn } from './joinSeedTurn';

function reason(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

async function applyPlan(store: ProjectionGreenfieldCommitStore, plan: ProjectionGreenfieldCommitPlan): Promise<DefinitionOutcome> {
  try {
    return await store.commitProjectionSourceCommit(plan);
  } catch (error) {
    return { status: 'unresolved', reason: reason(error, 'Unknown projection write outcome.') };
  }
}

type Routing<T> = ReturnType<typeof planGreenfieldRouting<T>>;

/** Joined turns own the entire generation, including primary edits and empty lookups.
 * Direct turns can determine the complete target set without consulting the store. */
export function reserveDefinition<T>(
  reservations: GreenfieldReservations,
  definition: GreenfieldDefinition<T>,
  store: ProjectionGreenfieldCommitStore,
  commit: ProjectionSourceCommit
): Promise<DefinitionOutcome | undefined> {
  const scope = [definition.definition.name, definition.generation];
  if (definition.joins.size) {
    return reservations.run([JSON.stringify(scope)], () =>
      routeDefinition(definition, commit, (routing) => executeDefinition(definition, store, commit, routing))
    );
  }
  return routeDefinition(definition, commit, (routing) => {
    const keys = routing.request.targetDocumentIds.map((id) => JSON.stringify([...scope, id]));
    return reservations.run(keys, () => executeDefinition(definition, store, commit, routing));
  });
}

async function routeDefinition<T>(
  definition: GreenfieldDefinition<T>,
  commit: ProjectionSourceCommit,
  run: (routing: Routing<T>) => Promise<DefinitionOutcome | undefined>
): Promise<DefinitionOutcome | undefined> {
  let routing: Routing<T>;
  try {
    routing = planGreenfieldRouting(definition, commit);
  } catch (error) {
    return { status: 'terminal', reason: reason(error, 'Projection routing failed.') };
  }
  return run(routing);
}

export async function executeDefinition<T>(
  definition: GreenfieldDefinition<T>,
  store: ProjectionGreenfieldCommitStore,
  commit: ProjectionSourceCommit,
  routing: Routing<T>
): Promise<DefinitionOutcome | undefined> {
  const { request, routes } = routing;
  if (!routes.length) return undefined;
  if (!request.targetDocumentIds.length && !request.routedMemberships.length) return { status: 'no_work' };
  requestGreenfieldViewEdits(request);
  try {
    if (definition.joinSeedReaders?.length) return await executeSeeded(definition, store, commit, routing);
    const plan = await store.loadProjectionSourceCommitSnapshot(request, (snapshot) => reduceGreenfieldCommit(definition, commit, request, routes, snapshot));
    return plan ? applyPlan(store, plan) : { status: 'no_work' };
  } catch (error) {
    const status = error instanceof GreenfieldProcessingError || error instanceof ProjectionGreenfieldSnapshotError ? 'terminal' : 'retryable';
    return { status, reason: reason(error, 'Projection snapshot unavailable.') };
  }
}

async function executeSeeded<T>(
  definition: GreenfieldDefinition<T>,
  store: ProjectionGreenfieldCommitStore,
  commit: ProjectionSourceCommit,
  { request, routes }: Routing<T>
): Promise<DefinitionOutcome> {
  const seeds = new JoinSeedTurn(definition.joinSeedReaders ?? [], performance.now());
  const observations = new GreenfieldSeedObservation(request, () => seeds.expired);
  while (!seeds.expired) {
    const observation = await store.loadProjectionSourceCommitSnapshot(request, (snapshot) =>
      observations.observe(snapshot, (edited) => reduceGreenfieldCommit(definition, commit, request, routes, snapshot, seeds, edited))
    );
    if (seeds.expired) break;
    if ('plan' in observation) return observation.plan ? applyPlan(store, observation.plan) : { status: 'no_work' };
    if (observation.need.some(({ key }) => seeds.loaded.has(key))) {
      return { status: 'terminal', reason: 'Join seed discovery made no progress.' };
    }
    // The read boundary has finished successfully, with no draft or Mongo transaction active.
    const failure = await seeds.load(observation.need);
    if (failure) return { status: failure.status === 'terminal' ? 'terminal' : 'retryable', reason: failure.reason };
  }
  return { status: 'retryable', reason: 'Join seed turn deadline exceeded.' };
}
