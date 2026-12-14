import type {
  JoinStreamDefinition,
  ProjectionHandler
} from '@redemeine/projection';
import {
  type ProjectionEvent,
  type ProjectionGreenfieldMemberBinding,
  type ProjectionGreenfieldProgressPlacement,
  type ProjectionGreenfieldScope,
  type ProjectionGreenfieldSnapshotRequest,
  type ProjectionSourceCommit,
  type ProjectionSourceEvent,
  isProjectionGreenfieldIdentifier,
  JoinTurnBudget,
  normalizeJoinCandidateResult,
  projectionGreenfieldMemberKey,
  resolveEventHandler
} from '@redemeine/projection-runtime-core';
import type { ProjectionCommitRegistryInput } from './commitCoordinatorContracts';
import { sourceEventToProjectionEvent } from './projectionCommitRouting';
import { requireSynchronousResult } from './projectionCommitCallbacks';
import { assertJoinSeedBindings } from './joinSeedReaders';

export type GreenfieldCardinality = 'single' | 'many';

export interface GreenfieldDefinition<T> extends ProjectionCommitRegistryInput<T> {
  readonly bindings: ReadonlyMap<string, GreenfieldCardinality>;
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
  const bindings = new Map<string, GreenfieldCardinality>();
  const joins = new Map<string, JoinStreamDefinition<T>>();
  for (const join of definition.joinStreams ?? []) {
    const type = join.aggregate.aggregateType;
    requireGreenfieldId(type);
    if (type === primary || bindings.has(type)) throw new Error(`Ambiguous greenfield join: ${type}.`);
    const candidateSelectors = join.candidateSelectors;
    if (
      candidateSelectors !== undefined &&
      (!candidateSelectors ||
        typeof candidateSelectors !== 'object' ||
        Array.isArray(candidateSelectors) ||
        Object.entries(candidateSelectors).some(([key, value]) => typeof value !== 'function' || !Object.hasOwn(join.handlers, key)))
    ) {
      throw new Error(`Greenfield .joinRight(${type}) requires matching handlers.`);
    }
    bindings.set(type, candidateSelectors === undefined && !hasInitializer(definition, type) ? 'single' : 'many');
    joins.set(type, {
      aggregate: join.aggregate,
      handlers: { ...join.handlers },
      ...(candidateSelectors === undefined ? {} : { candidateSelectors: { ...candidateSelectors } })
    });
  }
  return {
    ...input,
    joinSeedReaders: Object.freeze([...(input.joinSeedReaders ?? [])]),
    bindings,
    joins,
    primary,
    progressPlacement,
    definition: {
      ...definition,
      fromStream: { aggregate: definition.fromStream.aggregate, handlers: { ...definition.fromStream.handlers } },
      ...(definition.joinInitializers && {
        joinInitializers: Object.freeze(definition.joinInitializers.map((init) => Object.freeze({ ...init })))
      }),
      ...(definition.hooks && { hooks: { ...definition.hooks } })
    }
  };
}

function hasInitializer<T>(definition: ProjectionCommitRegistryInput<T>['definition'], type: string): boolean {
  return definition.joinInitializers?.some(({ binding }) => binding.sourceAggregateType === type) ?? false;
}

function assertGreenfieldJoinCapabilities<T>(definition: ProjectionCommitRegistryInput<T>['definition']): void {
  if (definition.joinMembership !== undefined && definition.joinMembership !== 'set-v1') {
    throw new Error('Unsupported greenfield join membership format.');
  }
  // The shared DSL's marker applies to the whole definition; a selector-free sibling is not an explicit singleton.
  if (
    definition.joinMembership === 'set-v1' &&
    (!definition.joinStreams?.length ||
      definition.joinStreams.some((join) => join.candidateSelectors === undefined && !hasInitializer(definition, join.aggregate.aggregateType)))
  ) {
    throw new Error('Ambiguous greenfield set-v1 join: every joined stream must declare .joinRight(), or use only .join() for single bindings.');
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
  return result;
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
