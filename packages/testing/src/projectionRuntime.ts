import { randomUUID } from 'node:crypto';
import { clearUncommittedEvents, extractUncommittedEvents } from '@redemeine/mirage';
import type { ProjectionDefinition } from '@redemeine/projection';
import { validateProjectionGreenfieldSourceCommit, type ProjectionGreenfieldScope } from '@redemeine/projection-runtime-core';
import { InMemoryGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-inmemory';
import { createGreenfieldProjectionCommitCoordinator } from '@redemeine/projection-worker-core';

type Events = ReturnType<typeof extractUncommittedEvents>;
type Stream = { streamId: string; sequence: number; version: number };
const generation = 'test';

function registration<T>(projection: ProjectionDefinition<T>) {
  // Read registration fields explicitly: object spread alone drops non-enumerable callbacks.
  const {
    name,
    subscriptions,
    joinMembership,
    joinInitializers,
    hooks,
    fromStream,
    joinStreams,
    identity,
    initialState,
    deduplication = { strategy: 'in_document' as const },
    ...rest
  } = projection;
  if (subscriptions?.length) {
    throw new Error(`createTestDepot: projection "${name}" cannot preconfigure subscriptions; subscribe from a handler.`);
  }
  if (joinInitializers?.length) {
    throw new Error(`createTestDepot: projection "${name}" requires join seed readers, which the depot does not provide.`);
  }
  if (deduplication?.strategy !== 'in_document' && deduplication?.strategy !== 'own_record') {
    throw new Error(`createTestDepot: projection "${name}" requires in_document or own_record deduplication.`);
  }
  return {
    generation,
    definition: {
      ...rest,
      name,
      subscriptions,
      fromStream,
      identity,
      initialState,
      deduplication,
      ...(joinMembership !== undefined && { joinMembership }),
      ...(hooks !== undefined && { hooks }),
      ...(joinInitializers !== undefined && { joinInitializers }),
      ...(joinStreams !== undefined && { joinStreams })
    }
  };
}

function sourceCommit(stream: Stream, aggregateType: string, aggregateId: string, events: Events) {
  const timestamp = new Date().toISOString();
  const result = validateProjectionGreenfieldSourceCommit({
    streamId: stream.streamId,
    commitId: randomUUID(),
    commitSequence: stream.sequence + 1,
    events: events.map((event, eventIndex) => ({
      eventId: randomUUID(),
      eventIndex,
      streamVersion: stream.version + eventIndex + 1,
      aggregateType,
      aggregateId,
      type: event.type,
      payload: event.payload ?? {},
      timestamp,
      ...(event.metadata !== undefined && { metadata: event.metadata })
    }))
  });
  if (!result.valid) throw new Error(`Invalid depot source commit: ${result.issues.join(', ')}`);
  return result.value;
}

export class DepotProjections {
  private readonly store = new InMemoryGreenfieldProjectionStore();
  private readonly scopes = new Map<object, ProjectionGreenfieldScope>();
  private readonly streams = new Map<string, Stream>();
  private readonly coordinator;
  private failure?: Error;

  constructor(projections: readonly ProjectionDefinition[]) {
    const definitions = projections.map((projection) => {
      const entry = registration(projection);
      this.scopes.set(projection, { projectionName: entry.definition.name, projectionGeneration: generation });
      return entry;
    });
    this.coordinator = createGreenfieldProjectionCommitCoordinator({ definitions, store: this.store });
  }

  assertHealthy() {
    if (this.failure) throw this.failure;
  }

  fail(stage: 'Mirage application' | 'projection', cause: unknown): never {
    // Neither Mirage advancement nor a previously committed definition can be rolled back.
    this.failure = new Error(`createTestDepot: ${stage} failed; discard this depot.`, { cause });
    if (cause instanceof Error) this.failure.message += ` ${cause.message}`;
    throw this.failure;
  }

  async project(aggregateType: string, aggregateId: string, mirage: Parameters<typeof extractUncommittedEvents>[0]) {
    try {
      const events = this.scopes.size ? extractUncommittedEvents(mirage) : [];
      clearUncommittedEvents(mirage);
      if (!events.length) return;
      const key = JSON.stringify([aggregateType, aggregateId]);
      const stream = this.streams.get(key) ?? { streamId: randomUUID(), sequence: 0, version: 0 };
      const commit = sourceCommit(stream, aggregateType, aggregateId, events);
      const outcome = await this.coordinator.process(commit);
      if (outcome.status !== 'completed') throw new Error(`${outcome.status}: ${outcome.reason}`);
      this.streams.set(key, { streamId: stream.streamId, sequence: commit.commitSequence, version: stream.version + events.length });
    } catch (cause) {
      this.fail('projection', cause);
    }
  }

  async get<T>(projection: ProjectionDefinition<T>, id: string): Promise<T | null> {
    const scope = this.scopes.get(projection);
    if (!scope) throw new Error(`createTestDepot.projections.get: projection "${projection.name}" is not registered`);
    this.assertHealthy();
    return this.store.readView(scope, id) as T | null;
  }
}
