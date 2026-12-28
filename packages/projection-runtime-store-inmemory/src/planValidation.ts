import {
  isPortableProjectionChangeJson,
  isProjectionGreenfieldIdentifier,
  isProjectionGreenfieldSequence,
  type ProjectionGreenfieldCommitPlan,
  type ProjectionGreenfieldScope,
  type ProjectionGreenfieldViewVersion,
  projectionGreenfieldHistoryKey,
  projectionGreenfieldMemberKey,
  projectionUuidToBase64Url22,
  validateJoinMembershipSeeds,
  validateJoinTargetSet
} from '@redemeine/projection-runtime-core';

export interface InMemoryProjectionRegistration extends ProjectionGreenfieldScope {
  readonly directOnly: boolean;
  readonly changesCollection?: string;
}

function scopeKey(scope: ProjectionGreenfieldScope): string {
  const parts = [scope.projectionName, scope.projectionGeneration];
  if (!parts.every(isProjectionGreenfieldIdentifier)) throw new Error('Invalid projection scope.');
  return JSON.stringify(parts);
}

export function register(projections?: readonly InMemoryProjectionRegistration[]) {
  const scopes = new Map<string, InMemoryProjectionRegistration>();
  for (const projection of projections ?? []) {
    const key = scopeKey(projection);
    if (scopes.has(key) || (projection.changesCollection !== undefined && !isProjectionGreenfieldIdentifier(projection.changesCollection))) {
      throw new Error('Invalid projection registration.');
    }
    scopes.set(key, { ...projection });
  }
  return (scope: ProjectionGreenfieldScope) => {
    const registration = scopes.get(scopeKey(scope));
    if (projections && !registration) throw new Error('Unregistered projection scope.');
    return registration;
  };
}

function validateHistory(plan: ProjectionGreenfieldCommitPlan, registration?: InMemoryProjectionRegistration) {
  const { history, sourceId, commitId, applicationId } = plan;
  const id = projectionGreenfieldHistoryKey(plan, sourceId, commitId, applicationId);
  if (registration && registration.changesCollection !== history?.collection) throw new Error('Invalid changes registration.');
  if (!history) return;
  if (
    history.kind !== 'changes' ||
    !isProjectionGreenfieldIdentifier(history.collection) ||
    history._id !== id ||
    scopeKey(history) !== scopeKey(plan) ||
    history.sourceId !== sourceId ||
    history.commitId !== commitId ||
    history.commitSequence !== plan.commitSequence ||
    history.applicationId !== applicationId
  )
    throw new Error('Invalid projection history identity.');
}

function validVersion(version: ProjectionGreenfieldViewVersion): boolean {
  return isProjectionGreenfieldSequence(version.revision) && isProjectionGreenfieldIdentifier(version.incarnation);
}

export class VersionConflict extends Error {}

function validateMembers(plan: ProjectionGreenfieldCommitPlan) {
  const keys = new Set<string>();
  for (const write of plan.members) {
    const key = projectionGreenfieldMemberKey(plan, write);
    if (keys.has(key)) throw new Error('Duplicate projection membership write.');
    keys.add(key);
    validateJoinTargetSet(write.targetDocumentIds);
    validateJoinMembershipSeeds(write);
  }
}

export function validatePlan(
  plan: ProjectionGreenfieldCommitPlan,
  registration: InMemoryProjectionRegistration | undefined,
  matches: (id: string, version: ProjectionGreenfieldViewVersion | null) => boolean
) {
  if (
    !isProjectionGreenfieldSequence(plan.commitSequence) ||
    plan.sourceProgressKey !== projectionUuidToBase64Url22(plan.sourceId) ||
    (plan.progressPlacement !== 'in_document' && plan.progressPlacement !== 'own_record') ||
    !Array.isArray(plan.views) ||
    !plan.views.length ||
    !Array.isArray(plan.members) ||
    (registration?.directOnly && plan.members.length)
  )
    throw new Error('Invalid projection commit plan.');
  validateHistory(plan, registration);
  const targets = new Set<string>();
  for (const { targetDocumentId, expectedVersion, nextVersion, state } of plan.views) {
    if (
      targets.has(targetDocumentId) ||
      !isProjectionGreenfieldIdentifier(targetDocumentId) ||
      (expectedVersion !== null && !validVersion(expectedVersion)) ||
      !isPortableProjectionChangeJson(state)
    ) {
      throw new Error('Invalid projection view write.');
    }
    targets.add(targetDocumentId);
    if (!matches(targetDocumentId, expectedVersion)) throw new VersionConflict('Projection view version conflict.');
    if (
      !validVersion(nextVersion) ||
      nextVersion.revision !== (expectedVersion?.revision ?? 0) + 1 ||
      (expectedVersion && nextVersion.incarnation !== expectedVersion.incarnation)
    ) {
      throw new Error('Invalid next projection version.');
    }
  }
  validateMembers(plan);
}
