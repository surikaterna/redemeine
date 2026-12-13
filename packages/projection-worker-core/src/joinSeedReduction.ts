import type {
  JoinSeedEventCoverage,
  JoinSeedProvenance
} from '@redemeine/projection';
import type {
  JoinSeedKey,
  JoinSeedRegistration
} from '@redemeine/projection/seed-contract';
import type {
  ProjectionEvent,
  JoinSeedEdge,
  ProjectionJoinSource,
  ProjectionSourceCommit,
  ProjectionSourceEvent
} from '@redemeine/projection-runtime-core';
import { checkedJoinMembershipKey, isJoinSeedIdentity, ownProjectionState, ProjectionJoinMembershipValidationError } from '@redemeine/projection-runtime-core';
import type { Draft } from 'immer';
import type { JoinSeedReader, JoinSeedRead } from './joinSeedReaders';
import { sourceEventToProjectionEvent } from './projectionCommitRouting';
import { observeThenable } from './synchronousResult';

export interface JoinSeedInput {
  readonly key: string;
  readonly aggregateId: string;
  readonly reader: JoinSeedReader;
  readonly expectedStreamId?: string;
}

export class NeedsJoinSeeds extends Error {
  constructor(readonly inputs: readonly JoinSeedInput[]) {
    super('Join initialization requires seed inputs.');
  }
}

export class NeedsJoinSeedMemberships extends Error {
  constructor(readonly bindings: readonly ProjectionJoinSource[]) {
    super('Join initialization requires a membership snapshot.');
  }
}

export interface JoinSeedInputs {
  readonly readers: ReadonlyMap<string, JoinSeedReader>;
  readonly loaded: ReadonlyMap<string, JoinSeedRead<unknown>>;
}

type SourceTurn = Pick<ProjectionSourceCommit, 'streamId' | 'commitSequence'>;

type Edge = { present: boolean; proof?: JoinSeedProvenance };

export interface JoinSeedEdges {
  observe(binding: ProjectionJoinSource): Edge | undefined;
  writeProof(binding: ProjectionJoinSource, proof: JoinSeedProvenance | undefined): void;
}

export function replaceJoinSeedProof(seeds: readonly JoinSeedEdge[] | undefined, target: string, proof: JoinSeedProvenance | undefined) {
  const entries = (seeds ?? []).filter((edge) => edge.targetDocumentId !== target);
  if (proof) entries.push({ targetDocumentId: target, provenance: proof });
  entries.sort((a, b) => (a.targetDocumentId < b.targetDocumentId ? -1 : 1));
  return entries;
}

function coverageFor(proof: JoinSeedProvenance, event: ProjectionSourceEvent, commit: SourceTurn): JoinSeedEventCoverage {
  if (event.aggregateType !== proof.aggregateType || event.aggregateId !== proof.aggregateId) return 'differentSource';
  const { position } = proof;
  if (position.kind === 'unknown') return 'unknown';
  if (commit.streamId !== position.streamId) throw new Error('Join seed proof does not refer to the triggering aggregate stream.');
  return commit.commitSequence <= position.commitSequence ? 'covered' : 'uncovered';
}

export function assertJoinSeedDeployment(proof: JoinSeedProvenance, reader: JoinSeedReader | undefined): void {
  const config = reader?.deployment;
  if (
    !config ||
    config.from !== proof.from ||
    config.seedName !== proof.seedName ||
    config.seedGeneration !== proof.seedGeneration ||
    (config.policy === 'proven') !== (proof.position.kind === 'throughCommit')
  ) {
    throw new Error('Stored join seed provenance does not match the deployment.');
  }
}

interface EdgeChange<T> {
  readonly binding: ProjectionJoinSource;
  readonly observed: boolean;
  readonly initial: JoinSeedProvenance | undefined;
  present: boolean | undefined;
  retainedProof: JoinSeedProvenance | undefined;
  requested?: { input: JoinSeedInput; initializer: JoinSeedRegistration<T>; order: number };
}

export class JoinSeedEvent<T> {
  readonly applied: JoinSeedProvenance[] = [];
  readonly coverage: JoinSeedEventCoverage | undefined;
  private readonly changes = new Map<string, EdgeChange<T>>();
  private order = 0;

  constructor(
    private readonly settings: {
      event: ProjectionSourceEvent;
      commit: SourceTurn;
      target: string;
      edges: JoinSeedEdges;
      initializers: readonly JoinSeedRegistration<T>[];
      seeds: JoinSeedInputs;
      order?: 'surviving-attachment';
    },
    joined: boolean
  ) {
    const { event, edges, seeds, commit } = settings;
    const proof = joined ? edges.observe(event)?.proof : undefined;
    if (proof) {
      assertJoinSeedDeployment(proof, seeds.readers.get(proof.aggregateType));
      this.coverage = coverageFor(proof, event, commit);
    }
  }

  prepareStage(type: string, id: string, subscribe: boolean, binding?: JoinSeedKey): () => void {
    const { edges, initializers, seeds, event, commit } = this.settings;
    const key = checkedJoinMembershipKey(type, id);
    const source = { aggregateType: type, aggregateId: id };
    const edge = edges.observe(source);
    const initializer = binding && initializers.find((item) => item.binding === binding && binding.sourceAggregateType === type);
    const reader = initializer && seeds.readers.get(type);
    if (binding !== undefined && (!initializer || !reader || !isJoinSeedIdentity(id))) {
      throw new ProjectionJoinMembershipValidationError('subscribeTo initialization requires the registered binding and a valid aggregate ID.');
    }
    const sameSource = event.aggregateType === type && event.aggregateId === id;
    const requested =
      initializer && reader
        ? {
            input: { key, aggregateId: id, reader, ...(sameSource ? { expectedStreamId: commit.streamId } : {}) },
            initializer,
            order: this.order++
          }
        : undefined;
    return () => this.stage(key, source, edge, subscribe, requested);
  }

  private stage(key: string, binding: ProjectionJoinSource, edge: Edge | undefined, subscribe: boolean, requested: EdgeChange<T>['requested']): void {
    let change = this.changes.get(key);
    if (!change) {
      const initial = edge?.proof;
      change = { binding, observed: edge !== undefined, initial, present: edge?.present, retainedProof: initial };
      this.changes.set(key, change);
    }
    if (!subscribe) {
      change.retainedProof = undefined;
      delete change.requested;
    } else if (change.present !== true && requested) change.requested = requested;
    change.present = subscribe;
  }

  finish(draft: Draft<T>): void {
    const { seeds, event, commit, target, edges, order } = this.settings;
    const changes = [...this.changes.values()];
    const effective = changes.flatMap((change) => (change.requested ? [{ change, request: change.requested }] : []));
    const unread = effective.filter(({ change }) => !change.observed).map(({ change }) => change.binding);
    // Even a cached seed must not run until the edge is known to need it.
    if (unread.length) throw new NeedsJoinSeedMemberships(unread);
    const missing: JoinSeedInput[] = [];
    for (const { request } of effective) {
      if (!seeds.loaded.has(request.input.key)) missing.push(request.input);
    }
    if (missing.length) throw new NeedsJoinSeeds(missing);
    // Indexed visits retain the first mention of each edge, including a canceled attempt.
    if (order === 'surviving-attachment') effective.sort((a, b) => a.request.order - b.request.order);
    for (const { change, request } of effective) {
      const seed = seeds.loaded.get(request.input.key)!;
      const coverage = coverageFor(seed.provenance, event, commit);
      runInitializer(request.initializer, draft, seed, target, sourceEventToProjectionEvent(event), coverage);
      this.applied.push(seed.provenance);
      change.retainedProof = seed.provenance;
    }
    for (const { binding, initial, retainedProof, requested } of changes) {
      // Reattaching replaces the edge even when a cached input supplies the same proof.
      if (requested || initial !== retainedProof) edges.writeProof(binding, retainedProof);
    }
  }
}

function runInitializer<T>(
  registration: JoinSeedRegistration<T>,
  draft: Draft<T>,
  seed: JoinSeedRead<unknown>,
  targetDocumentId: string,
  event: ProjectionEvent,
  coverage: JoinSeedEventCoverage
): void {
  const detachedEvent = structuredClone(event);
  // The callback sees a detached source event, not a BSON value to be persisted.
  if (!ownProjectionState(detachedEvent)) throw new Error('Join initializer event could not be made immutable.');
  const result: unknown = registration.initialize(
    draft,
    seed.state,
    Object.freeze({ event: detachedEvent, targetDocumentId, provenance: seed.provenance, coverage })
  );
  if (result === undefined) return;
  observeThenable(result);
  throw new Error('Projection .onJoinInitialize() must be synchronous and may only mutate the draft.');
}
