import { createMirage, dispatch as mirageDispatch, type BuiltAggregate, type Mirage } from '@redemeine/mirage';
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
  readonly sagas?: readonly SagaRegistrationLike[];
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

function createCommandProcessor(aggregates: readonly AggregateDefinitionLike[], projections: DepotProjections) {
  const commandRoute = buildCommandRouting(aggregates);
  const mirages = new Map<string, Mirage<any, any, any, any>>();

  const resolveAggregateForCommand = (command: CommandEnvelope): AggregateDefinitionLike | undefined => {
    const direct = commandRoute.get(command.type);
    if (direct) {
      return direct;
    }

    const aggregatePrefix = command.type.split('.')[0];
    return aggregates.find((candidate) => getAggregateTypeFromDefinition(candidate) === aggregatePrefix);
  };

  const getOrCreateMirage = (aggregate: AggregateDefinitionLike, aggregateId: string) => {
    const key = JSON.stringify([getAggregateTypeFromDefinition(aggregate), aggregateId]);
    const existing = mirages.get(key);
    if (existing) {
      return existing;
    }

    const mirage = createMirage(aggregate, aggregateId) as Mirage<any, any, any, any>;
    mirages.set(key, mirage);
    return mirage;
  };

  return async (command: CommandEnvelope): Promise<void> => {
    projections.assertHealthy();
    const aggregate = resolveAggregateForCommand(command);
    if (!aggregate) {
      throw new Error(`createTestDepot.dispatch: no aggregate registered for command type "${command.type}"`);
    }

    const aggregateId = resolveAggregateId(command);
    const mirage = getOrCreateMirage(aggregate, aggregateId);

    await Promise.resolve(mirageDispatch(mirage, command));

    // TODO: Saga event routing will be implemented when @redemeine/saga ships stable types
    await projections.project(getAggregateTypeFromDefinition(aggregate), aggregateId, mirage);
  };
}

export function createTestDepot(options: CreateTestDepotOptions): TestDepot {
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
