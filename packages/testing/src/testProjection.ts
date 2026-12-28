import { types } from 'node:util';
import { enablePatches, produceWithPatches, type Draft, type Patch } from 'immer';
import type { ProjectionContext } from '@redemeine/projection';
import { resolveEventHandler } from '@redemeine/projection-runtime-core';

export interface TestProjectionEvent {
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly sequence: number;
  readonly timestamp: string;
  readonly metadata?: Record<string, unknown>;
}

export interface TestProjectionContext extends ProjectionContext {
  getSubscriptions(): Array<{ aggregate: { aggregateType: string }; aggregateId: string }>;
}

export interface TestProjectionDefinition<TState> {
  readonly joinMembership?: 'set-v1';
  readonly joinInitializers?: readonly unknown[];
  readonly fromStream: {
    readonly aggregate: { aggregateType: string };
    readonly handlers: Record<string, (state: Draft<TState>, event: TestProjectionEvent, ctx: TestProjectionContext) => void>;
  };
  readonly joinStreams?: readonly {
    readonly aggregate: { aggregateType: string };
    readonly handlers: Record<string, (state: Draft<TState>, event: TestProjectionEvent, ctx: TestProjectionContext) => void>;
  }[];
  readonly initialState: (documentId: string) => TState;
  readonly hooks?: {
    readonly afterEach?: (state: Draft<TState>, event: TestProjectionEvent) => void;
  };
}

enablePatches();

export type TestProjectionApplyResult<TState> = {
  readonly state: TState;
  readonly patches: readonly Patch[];
};

export interface TestProjectionFixture<TState> {
  withState(state: TState): TestProjectionFixture<TState>;
  applyEvent(event: TestProjectionEvent): TestProjectionApplyResult<TState>;
  getState(): TState;
}

function createContext(): TestProjectionContext {
  const subscriptions: Array<{ aggregate: { aggregateType: string }; aggregateId: string }> = [];
  const unsubscriptions: Array<{ aggregate: { aggregateType: string }; aggregateId: string }> = [];

  return {
    subscribeTo(aggregate, aggregateId) {
      if (!('aggregateType' in aggregate)) throw new Error('Join initialization requires the native source-commit coordinator.');
      subscriptions.push({ aggregate, aggregateId });
    },
    unsubscribeFrom(aggregate, aggregateId) {
      unsubscriptions.push({ aggregate, aggregateId });
    },
    getSubscriptions() {
      const remaining = new Map<string, { aggregate: { aggregateType: string }; aggregateId: string }>();

      for (const subscription of subscriptions) {
        remaining.set(`${subscription.aggregate.aggregateType}:${subscription.aggregateId}`, subscription);
      }

      for (const unsubscription of unsubscriptions) {
        remaining.delete(`${unsubscription.aggregate.aggregateType}:${unsubscription.aggregateId}`);
      }

      return Array.from(remaining.values());
    }
  };
}

function findHandler<TState>(
  projection: TestProjectionDefinition<TState>,
  event: TestProjectionEvent
): ((state: Draft<TState>, event: TestProjectionEvent, ctx: TestProjectionContext) => void) | null {
  const stream =
    event.aggregateType === projection.fromStream.aggregate.aggregateType
      ? projection.fromStream
      : projection.joinStreams?.find(({ aggregate }) => aggregate.aggregateType === event.aggregateType);
  if (!stream) return null;
  return resolveEventHandler(stream.handlers, event.type, event.aggregateType)?.handler ?? null;
}

function runSynchronous<T>(name: 'handler' | 'afterEach' | 'initialState', callback: (...args: never[]) => unknown, invoke: () => T): T {
  const message = `Projection ${name} must be synchronous.`;
  if (types.isAsyncFunction(callback) || types.isGeneratorFunction(callback)) throw new Error(message);
  const result = invoke();
  if (types.isGeneratorObject(result)) throw new Error(message);
  const then = (result as PromiseLike<unknown> | null | undefined)?.then;
  if (typeof then !== 'function') return result;
  // Observe rejections even for wrapped async callbacks and single-read thenables.
  void Promise.resolve({
    // biome-ignore lint/suspicious/noThenProperty: Forward the captured continuation after the draft is revoked.
    then: (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => Reflect.apply(then, result, [resolve, reject])
  }).catch(() => undefined);
  throw new Error(message);
}

export function testProjection<TState>(projection: TestProjectionDefinition<TState>): TestProjectionFixture<TState> {
  if (projection.joinInitializers?.length) throw new Error('.onJoinInitialize() requires the native source-commit coordinator.');
  const { joinMembership, fromStream, joinStreams } = projection;
  if (joinMembership || 'candidateSelectors' in fromStream || joinStreams?.some((stream) => 'candidateSelectors' in stream)) {
    throw new Error('.joinRight() requires the native source-commit coordinator.');
  }
  const initialState = projection.initialState;
  let state = runSynchronous('initialState', initialState, () => initialState.call(projection, 'test-projection'));

  const fixture: TestProjectionFixture<TState> = {
    withState(nextState: TState) {
      state = nextState;
      return fixture;
    },
    applyEvent(event: TestProjectionEvent) {
      const handler = findHandler(projection, event);
      if (!handler) return { state, patches: [] };

      const [nextState, patches] = produceWithPatches(state, (draft) => {
        runSynchronous('handler', handler, () => handler(draft, event, createContext()));
        const hooks = projection.hooks;
        const afterEach = hooks?.afterEach;
        if (afterEach) runSynchronous('afterEach', afterEach, () => Reflect.apply(afterEach, hooks, [draft, event]));
      });

      state = nextState;

      return {
        state,
        patches
      };
    },
    getState() {
      return state;
    }
  };

  return fixture;
}
