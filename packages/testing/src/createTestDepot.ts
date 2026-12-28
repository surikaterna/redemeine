import { createMirage, dispatch as mirageDispatch, type BuiltAggregate } from '@redemeine/mirage';
import type { ProjectionDefinition } from '@redemeine/projection';
import { DepotProjections } from './projectionRuntime';

type CommandEnvelope = {
  readonly type: string;
  readonly payload: unknown;
  readonly metadata?: Record<string, unknown>;
};

type AggregateDefinitionLike = BuiltAggregate<any, any, any, any, any>;

type SagaRegistrationLike = {
  readonly handlers?: ReadonlyArray<{
    readonly aggregateType?: string;
    readonly handlers: Record<string, unknown>;
  }>;
};

export interface CreateTestDepotOptions {
  readonly aggregates: readonly AggregateDefinitionLike[];
  /** @deprecated Nonempty registrations throw. Exercise sagas separately with testSaga. */
  readonly sagas?: readonly SagaRegistrationLike[];
  /** Hosted routing skips unmatched primary events: no view creation and no afterEach. */
  readonly projections?: readonly ProjectionDefinition<any>[];
}

export interface TestDepot {
  dispatch(command: CommandEnvelope): Promise<void>;
  waitForIdle(): Promise<void>;
  projections: {
    get<TState>(projection: ProjectionDefinition<TState>, id: string): Promise<TState | null>;
  };
}

function getAggregateTypeFromDefinition(aggregate: AggregateDefinitionLike): string {
  return aggregate.aggregateType ?? 'unknown';
}

function resolveAggregateId(command: CommandEnvelope): string {
  const payload = command.payload;
  if (payload && typeof payload === 'object') {
    const id = (payload as Record<string, unknown>).id;
    if (id !== undefined) {
      return String(id);
    }
  }

  const metadataAggregateId = command.metadata?.aggregateId;
  if (metadataAggregateId !== undefined) {
    return String(metadataAggregateId);
  }

  return 'test-aggregate';
}

function buildCommandRouting(aggregates: readonly AggregateDefinitionLike[]): Map<string, AggregateDefinitionLike> {
  const route = new Map<string, AggregateDefinitionLike>();
  for (const aggregate of aggregates) {
    for (const commandType of Object.keys(aggregate.pure.commandProcessors)) {
      route.set(commandType, aggregate);
    }
  }

  return route;
}

function createStreamProcessor(aggregate: AggregateDefinitionLike, aggregateId: string, projections: DepotProjections) {
  let applicationStarted = false;
  // Mirage records pending events only after apply returns. Observe entry instead:
  // even a first apply that throws may have touched live state.
  const apply: AggregateDefinitionLike['apply'] = (state, event) => {
    applicationStarted = true;
    return aggregate.apply(state, event);
  };
  const observed: AggregateDefinitionLike = Object.create(aggregate, { apply: { value: apply } });
  const mirage = createMirage(observed, aggregateId);
  const aggregateType = getAggregateTypeFromDefinition(aggregate);

  return async (command: CommandEnvelope) => {
    applicationStarted = false;
    try {
      await mirageDispatch(mirage, command);
    } catch (cause) {
      if (applicationStarted) projections.fail('Mirage application', cause);
      throw cause;
    }
    await projections.project(aggregateType, aggregateId, mirage);
  };
}

function createCommandProcessor(aggregates: readonly AggregateDefinitionLike[], projections: DepotProjections) {
  const commandRoute = buildCommandRouting(aggregates);
  const streams = new Map<string, ReturnType<typeof createStreamProcessor>>();

  const resolveAggregateForCommand = (command: CommandEnvelope): AggregateDefinitionLike | undefined => {
    const direct = commandRoute.get(command.type);
    if (direct) {
      return direct;
    }

    const aggregatePrefix = command.type.split('.')[0];
    return aggregates.find((candidate) => getAggregateTypeFromDefinition(candidate) === aggregatePrefix);
  };

  return async (command: CommandEnvelope): Promise<void> => {
    projections.assertHealthy();
    const aggregate = resolveAggregateForCommand(command);
    if (!aggregate) {
      throw new Error(`createTestDepot.dispatch: no aggregate registered for command type "${command.type}"`);
    }

    const aggregateId = resolveAggregateId(command);
    const key = JSON.stringify([getAggregateTypeFromDefinition(aggregate), aggregateId]);
    let process = streams.get(key);
    if (!process) {
      process = createStreamProcessor(aggregate, aggregateId, projections);
      streams.set(key, process);
    }
    await process(command);
  };
}

export function createTestDepot(options: CreateTestDepotOptions): TestDepot {
  if (options.sagas?.length) throw new Error('createTestDepot does not route sagas. Use testSaga separately.');
  const projections = new DepotProjections(options.projections ?? []);
  const processCommand = createCommandProcessor(options.aggregates, projections);
  const queue: Array<{ command: CommandEnvelope; resolve(): void; reject(error: unknown): void }> = [];
  let activeDrain: Promise<void> | undefined;

  async function drain() {
    for (let next = queue.shift(); next; next = queue.shift()) {
      try {
        await processCommand(next.command);
        next.resolve();
      } catch (error) {
        next.reject(error);
      }
    }
    activeDrain = undefined;
  }

  return {
    dispatch(command) {
      return new Promise<void>((resolve, reject) => {
        queue.push({ command, resolve, reject });
        activeDrain ??= Promise.resolve().then(drain);
      });
    },
    async waitForIdle() {
      while (activeDrain) await activeDrain;
    },
    projections: { get: (projection, id) => projections.get(projection, id) }
  };
}
