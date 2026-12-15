import type { JoinStreamDefinition, ProjectionHandler } from '@redemeine/projection';
import {
  isProjectionGreenfieldIdentifier,
  JoinTurnBudget,
  normalizeJoinCandidateResult,
  type ProjectionEvent,
  type ProjectionGreenfieldMemberBinding,
  type ProjectionGreenfieldProgressPlacement,
  type ProjectionGreenfieldScope,
  type ProjectionGreenfieldSnapshotRequest,
  type ProjectionSourceCommit,
  type ProjectionSourceEvent,
  projectionGreenfieldMemberKey,
  resolveEventHandler
} from '@redemeine/projection-runtime-core';
import type { ProjectionCommitRegistryInput } from './commitRegistrationContracts';
import { assertJoinSeedBindings } from './joinSeedReaders';
import { sourceEventToProjectionEvent } from './projectionCallbackEvent';
import { requireSynchronousResult } from './projectionCommitCallbacks';
import { snapshotCallbacks } from './snapshotCallbacks';

export interface GreenfieldDefinition<T> extends ProjectionCommitRegistryInput<T> {
  readonly takeOwned?: import('./greenfieldReducer').TakeOwnedGreenfieldCapture | undefined;
  readonly joins: ReadonlyMap<string, JoinStreamDefinition<T>>;
  readonly primary: string;
  readonly progressPlacement: ProjectionGreenfieldProgressPlacement;
}

export interface GreenfieldRoute<T> {
  readonly event: ProjectionEvent;
  readonly source: ProjectionSourceEvent;
  readonly handler: ProjectionHandler<T>;
  readonly memberKey?: string;
  readonly candidates: readonly string[];
}

export function requireGreenfieldId(value: unknown): asserts value is string {
  if (!isProjectionGreenfieldIdentifier(value)) throw new Error('Expected a nonempty, well-formed projection identifier.');
}

function normalizeDefinition<T>(input: ProjectionCommitRegistryInput<T>, capable: boolean): GreenfieldDefinition<T> {
  const { definition, generation, projectionChanges } = input;
  assertJoinSeedBindings(definition, input.joinSeedReaders ?? [], capable);
  assertGreenfieldJoinCapabilities(definition);
  requireGreenfieldId(definition.name);
  requireGreenfieldId(generation);
  if (projectionChanges !== undefined) requireGreenfieldId(projectionChanges);
  const primary = definition.fromStream.aggregate.aggregateType;
  requireGreenfieldId(primary);
  if (definition.reverseSubscribeStreams?.length) throw new Error('Greenfield projections do not support reverse subscriptions.');
  const progressPlacement = definition.deduplication.strategy;
  if (progressPlacement !== 'in_document' && progressPlacement !== 'own_record') {
    throw new Error('Greenfield projections require target progress.');
  }
  const joins = new Map<string, JoinStreamDefinition<T>>();
  for (const join of definition.joinStreams ?? []) {
    const type = join.aggregate.aggregateType;
    requireGreenfieldId(type);
    if (type === primary || joins.has(type)) throw new Error(`Ambiguous greenfield join: ${type}.`);
    joins.set(type, snapshotJoin(join, type));
  }
  return {
    ...input,
    joinSeedReaders: Object.freeze([...(input.joinSeedReaders ?? [])]),
    joins,
    primary,
    progressPlacement,
    definition: {
      ...definition,
      fromStream: { aggregate: definition.fromStream.aggregate, handlers: snapshotCallbacks(definition.fromStream.handlers) },
      ...(definition.joinInitializers && {
        joinInitializers: Object.freeze(definition.joinInitializers.map((init) => Object.freeze({ ...init })))
      }),
      ...(definition.hooks && { hooks: { ...definition.hooks } })
    }
  };
}

function snapshotJoin<T>(join: JoinStreamDefinition<T>, type: string): JoinStreamDefinition<T> {
  const { aggregate, candidateSelectors: selectors } = join;
  const handlers = snapshotCallbacks(join.handlers);
  if (selectors === undefined) return { aggregate, handlers };
  const message = `Greenfield .joinRight(${type}) requires matching handlers.`;
  if (!selectors || typeof selectors !== 'object' || Array.isArray(selectors)) throw new Error(message);
  const candidateSelectors = snapshotCallbacks(selectors);
  if (Object.entries(candidateSelectors).some(([key, value]) => typeof value !== 'function' || !Object.hasOwn(handlers, key))) {
    throw new Error(message);
  }
  return { aggregate, handlers, candidateSelectors };
}

function assertGreenfieldJoinCapabilities<T>(definition: ProjectionCommitRegistryInput<T>['definition']): void {
  if (definition.joinMembership !== undefined && definition.joinMembership !== 'set-v1') {
    throw new Error('Unsupported greenfield join membership format.');
  }
  if (definition.joinMembership === 'set-v1' && !definition.joinStreams?.length) {
    throw new Error('Greenfield set-v1 definitions require a joined stream.');
  }
}

export function normalizeGreenfieldRegistry<T>(definitions: readonly ProjectionCommitRegistryInput<T>[], capable: boolean): readonly GreenfieldDefinition<T>[] {
  const seen = new Set<string>();
  return definitions.map((input) => {
    const definition = normalizeDefinition(input, capable);
    const key = JSON.stringify([input.definition.name, input.generation]);
    if (seen.has(key)) throw new Error(`Duplicate greenfield projection registration: ${key}.`);
    seen.add(key);
    return definition;
  });
}

function directTargets<T>(definition: GreenfieldDefinition<T>, event: ProjectionEvent): readonly string[] {
  const result = definition.definition.identity(event);
  requireSynchronousResult(result, 'identity');
  if (typeof result === 'string') return [result];
  if (!Array.isArray(result)) throw new Error('Projection identity must return target IDs synchronously.');
  // Never retain an identity callback's mutable array across reservation or retry.
  return Object.freeze([...result]);
}

function planGreenfieldEvent<T>(
  registration: GreenfieldDefinition<T>,
  source: ProjectionSourceEvent,
  budget: JoinTurnBudget,
  scope: ProjectionGreenfieldScope,
  memberships: Map<string, ProjectionGreenfieldMemberBinding>
): GreenfieldRoute<T> | undefined {
  const { definition, joins } = registration;
  const direct = source.aggregateType === registration.primary;
  const join = joins.get(source.aggregateType);
  const stream = direct ? definition.fromStream : join;
  if (!stream) return undefined;
  const match = resolveEventHandler(stream.handlers, source.type, source.aggregateType);
  if (!match) return undefined;
  const { key, handler } = match;
  // The coordinator owns a deeply frozen commit; only the shallow callback wrapper is new.
  const event = Object.freeze(sourceEventToProjectionEvent(source));
  if (direct) return { event, source, handler, candidates: directTargets(registration, event) };
  const binding = { aggregateType: source.aggregateType, aggregateId: source.aggregateId };
  const memberKey = projectionGreenfieldMemberKey(scope, binding);
  memberships.set(memberKey, binding);
  const selectors = join?.candidateSelectors;
  const selector = selectors && Object.hasOwn(selectors, key) ? selectors[key] : undefined;
  const candidates = normalizeJoinCandidateResult(selector?.(event), budget);
  return { event, source, handler, memberKey, candidates };
}

export function planGreenfieldRouting<T>(
  registration: GreenfieldDefinition<T>,
  commit: ProjectionSourceCommit
): {
  request: ProjectionGreenfieldSnapshotRequest;
  routes: readonly GreenfieldRoute<T>[];
} {
  const targetDocumentIds = new Set<string>();
  const memberships = new Map<string, ProjectionGreenfieldMemberBinding>();
  const budget = new JoinTurnBudget();
  const request = {
    projectionName: registration.definition.name,
    projectionGeneration: registration.generation,
    sourceId: commit.streamId,
    progressPlacement: registration.progressPlacement
  };
  const routes: GreenfieldRoute<T>[] = [];
  for (let index = 0; index < commit.events.length; index++) {
    const event = commit.events[index]!;
    const route = planGreenfieldEvent(registration, event, budget, request, memberships);
    if (!route) continue;
    for (const id of route.candidates) {
      requireGreenfieldId(id);
      targetDocumentIds.add(id);
    }
    routes.push(route);
  }
  return { request: { ...request, targetDocumentIds: [...targetDocumentIds].sort(), routedMemberships: [...memberships.values()] }, routes };
}
