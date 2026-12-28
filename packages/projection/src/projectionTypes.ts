import type { Draft } from 'immer';
import type { ProjectionDeduplicationStrategy } from './deduplication';
import type { InheritExtended, InheritToken } from './inherit';
import type { JoinSeed, JoinSeedBinding, JoinSeedEventCoverage, JoinSeedInitializer, JoinSeedRegistration } from './joinSeed';
import type { ResolvedHandlerEventType } from './resolvedEventHandlers';
import type { ProjectionEvent as BaseProjectionEvent } from './types';

/** Hooks for cross-cutting projection concerns (e.g., metadata tracking) */
export interface ProjectionHooks<TState> {
  /** Runs synchronously after the handler on the same draft. Do not retain the draft. */
  afterEach?: (state: Draft<TState>, event: BaseProjectionEvent) => void;
}

type HandlerEvent<TPayload, TType extends string> = Omit<BaseProjectionEvent, 'payload' | 'type'> & {
  payload: TPayload;
  type: TType;
};

type ProjectorPayload<TProjector> = TProjector extends (...args: infer TArgs) => unknown
  ? TArgs extends [unknown, infer TEvent, ...unknown[]]
    ? TEvent extends { payload: infer TPayload }
      ? TPayload
      : unknown
    : unknown
  : unknown;

type ProjectionProjector = (...args: never[]) => unknown;

type EventProjectorsOf<TAggregate> = TAggregate extends { pure: { eventProjectors: infer TProjectors } }
  ? TProjectors extends Record<string, ProjectionProjector>
    ? TProjectors
    : never
  : never;

export type ProjectionAggregateSource = {
  aggregateType: string;
  pure: { eventProjectors: Record<string, unknown> };
};

declare const MIRROR_TYPES_UNSPECIFIED: unique symbol;
type MirrorTypesUnspecified = typeof MIRROR_TYPES_UNSPECIFIED;
type MirrorState<TState> = TState extends MirrorTypesUnspecified ? unknown : TState;
type ApplyToDraft<TState, TEvent> = [TState, TEvent] extends [MirrorTypesUnspecified, MirrorTypesUnspecified]
  ? (...args: never[]) => void
  : (draft: TState, event: TEvent) => void;

/** Extended source required for mirror — provides draft mutation and initial state */
export type MirrorableAggregateSource<TState = MirrorTypesUnspecified, TEvent = MirrorTypesUnspecified> = ProjectionAggregateSource & {
  initialState: MirrorState<TState>;
  applyToDraft: ApplyToDraft<TState, TEvent>;
};

export type MirrorableAggregateConstraint = ProjectionAggregateSource & {
  initialState: unknown;
  applyToDraft: MirrorableAggregateSource['applyToDraft'];
};

/** Prefer the aggregate model marker; structural sources fall back to initialState without an aggregate dependency. */
export type AggregateStateOf<T> = T extends unknown
  ? '__stateType' extends keyof T
    ? T extends { readonly __stateType?: infer S }
      ? S
      : never
    : T extends { initialState: infer S }
      ? S
      : never
  : never;

type RegistryOf<T> = '__registryType' extends keyof T ? (T extends { readonly __registryType?: infer Registry } ? NonNullable<Registry> : {}) : {};

type MountedProjectors<Entry> = Entry extends { kind: 'list' | 'map'; entity: { projectors: infer Projectors } } ? Projectors : {};

// Registry metadata preserves direct mounts, not exhaustive nested/mixin alias provenance.
type MountedPayloadEntries<Registry> = {
  [Mount in keyof Registry & string]: {
    [Key in keyof MountedProjectors<Registry[Mount]> & string]: {
      key: `${Mount}:${Key}`;
      payload: ProjectorPayload<MountedProjectors<Registry[Mount]>[Key]>;
    };
  }[keyof MountedProjectors<Registry[Mount]> & string];
}[keyof Registry & string];

type DirectMountedPayloads<T> = {
  [Entry in MountedPayloadEntries<RegistryOf<T>> as Entry['key']]: Entry['payload'];
};

/** Extract aggregate event payloads from built aggregates or explicit definitions. */
type RootEventPayloadMap<TAggregate> = [EventProjectorsOf<TAggregate>] extends [never]
  ? TAggregate extends AggregateDefinition<unknown, infer TPayloads>
    ? TPayloads
    : Record<string, unknown>
  : {
      [K in keyof EventProjectorsOf<TAggregate> & string]: ProjectorPayload<EventProjectorsOf<TAggregate>[K]>;
    };

export type AggregateEventPayloadMap<TAggregate> = RootEventPayloadMap<TAggregate> & DirectMountedPayloads<TAggregate>;

export type AggregateEventKeys<TAggregate> = keyof AggregateEventPayloadMap<TAggregate> & string;

export type AggregateEventPayloadByKey<TAggregate, TEventKey extends AggregateEventKeys<TAggregate>> = AggregateEventPayloadMap<TAggregate>[TEventKey];

type HandlerEventTypeByKey<TAggregate, TEventKey extends string> = ResolvedHandlerEventType<TAggregate, TEventKey>;

export interface AggregateDefinition<TState, TPayloads extends Record<string, unknown>> {
  aggregateType: string;
  initialState: TState;
  pure: { eventProjectors: Record<string, ProjectionProjector> };
  metadata?: {
    commands?: Record<string, unknown>;
    events?: Record<string, unknown>;
  };
}

export interface ProjectionContext {
  subscribeTo(source: { aggregateType: string } | JoinSeedBinding, aggregateId: string): void;
  readonly joinSeedCoverage?: JoinSeedEventCoverage;
  unsubscribeFrom(aggregate: { aggregateType: string }, aggregateId: string): void;
}

export type ProjectionHandler<TState, TEvent extends BaseProjectionEvent = BaseProjectionEvent> = (
  state: TState,
  event: TEvent,
  context: ProjectionContext
) => void;

export type ProjectionHandlers<TState, TPayloads extends Record<string, unknown>> = {
  [K in keyof TPayloads & string]?: ProjectionHandler<TState, HandlerEvent<NonNullable<TPayloads[K]>, HandlerEventTypeByKey<unknown, K>>>;
};

type AggregateHandlerEvent<TAggregate, K extends AggregateEventKeys<TAggregate>> = HandlerEvent<
  NonNullable<AggregateEventPayloadByKey<TAggregate, K>>,
  HandlerEventTypeByKey<TAggregate, K>
>;

export type ProjectionCandidateSelector<TEvent = BaseProjectionEvent> = (event: Readonly<TEvent>) => string | readonly string[] | null | undefined;

export type ProjectionCandidateSelectors<TAggregate> = {
  [K in AggregateEventKeys<TAggregate>]?: ProjectionCandidateSelector<AggregateHandlerEvent<TAggregate, K>>;
};

export type ProjectionHandlersForAggregate<TState, TAggregate> = {
  [K in AggregateEventKeys<TAggregate>]?: ProjectionHandler<TState, AggregateHandlerEvent<TAggregate, K>>;
};

export type InheritableHandlersForAggregate<TState, TAggregate> = {
  [K in AggregateEventKeys<TAggregate>]?:
    | ProjectionHandler<TState, AggregateHandlerEvent<TAggregate, K>>
    | InheritToken
    | InheritExtended<TState, AggregateHandlerEvent<TAggregate, K>>;
};

export interface ProjectionStreamDefinition<TState> {
  aggregate: { aggregateType: string };
  handlers: Record<string, ProjectionHandler<TState>>;
}

export interface JoinStreamDefinition<TState> {
  aggregate: { aggregateType: string };
  handlers: Record<string, ProjectionHandler<TState>>;
  candidateSelectors?: Readonly<Record<string, ProjectionCandidateSelector>>;
}

export interface ProjectionDefinition<TState = unknown> {
  name: string;
  fromStream: ProjectionStreamDefinition<TState>;
  joinStreams?: JoinStreamDefinition<TState>[];
  joinMembership?: 'set-v1';
  joinInitializers?: readonly JoinSeedRegistration<TState>[];
  initialState: (documentId: string) => TState;
  identity: (event: BaseProjectionEvent) => string | readonly string[];
  subscriptions: Array<{ aggregate: { aggregateType: string }; aggregateId: string }>;
  hooks?: ProjectionHooks<TState>;
  /** Required by commit-native runtimes. Omission is retained for legacy definitions only. */
  deduplication?: ProjectionDeduplicationStrategy;
}

export interface ProjectionCommitDefinition<TState = unknown> extends Omit<ProjectionDefinition<TState>, 'deduplication'> {
  deduplication: ProjectionDeduplicationStrategy;
}

type FluentProjectionBuilder<TState, TCommit extends boolean, TUnbound extends boolean = false> = TUnbound extends true
  ? FactoryFreeBuilder<TCommit>
  : TCommit extends true
    ? ProjectionCommitBuilder<TState>
    : ProjectionBuilder<TState>;

type MirrorTarget<TState, TAggregate, TUnbound extends boolean> = TUnbound extends true ? AggregateStateOf<TAggregate> : TState;

// Inherited handlers can both read and replace shared fields. Extra view fields are fine,
// but a narrower shared field would invalidate a previously configured hook after a write.
type MirrorBranch<State, Model> = [State] extends [Model] ? ([Model] extends [Pick<State, keyof State & keyof Model>] ? true : false) : false;

// Distribute before extracting the model or picking fields: both operations can erase
// a missing property or a narrower write constraint in one branch of a union.
type MirrorBranches<State, Source> = Source extends unknown ? (State extends unknown ? MirrorBranch<State, AggregateStateOf<Source>> : never) : never;
type CompatibleMirror<State, Source> = false extends MirrorBranches<State, Source> ? never : unknown;

declare const FACTORY_FREE: unique symbol;

interface BuilderStage<TState, TCommit extends boolean, TUnbound extends boolean> {
  // Generic methods alone are structurally compatible when both stages expose unknown.
  readonly [FACTORY_FREE]?: TUnbound;
  onJoinInitialize<TSource extends { aggregateType: string }, TSeed>(
    binding: JoinSeed<TSource, TSeed>,
    initialize: JoinSeedInitializer<TState, NoInfer<TSeed>>
  ): FluentProjectionBuilder<TState, TCommit, TUnbound>;
  initialState<S extends TState>(fn: (id: string) => S): FluentProjectionBuilder<TUnbound extends true ? S : TState, TCommit>;
  identity(fn: (event: BaseProjectionEvent) => string | readonly string[]): FluentProjectionBuilder<TState, TCommit, TUnbound>;
  from<TAggregate extends ProjectionAggregateSource>(
    aggregate: TAggregate,
    handlers: InheritableHandlersForAggregate<TState, TAggregate>
  ): FluentProjectionBuilder<TState, TCommit, TUnbound>;
  join<TAggregate extends { aggregateType: string }>(
    aggregate: TAggregate,
    handlers: ProjectionHandlersForAggregate<TState, TAggregate>
  ): FluentProjectionBuilder<TState, TCommit, TUnbound>;
  /**
   * Opt in to membership sets for this projection. Requires the native source-commit
   * coordinator and a store that supports membership sets; an empty map still opts in.
   *
   * Use local event keys from the matching `.join()` handlers, even when naming
   * rules map them to different wire names. Each selector runs synchronously on the
   * event alone, without a draft or handler context. The coordinator routes to the
   * deduplicated union of candidate IDs and saved members. Selecting a target does
   * not save a subscription: the handler must explicitly attach or detach its
   * current target with `ctx.subscribeTo` or `ctx.unsubscribeFrom`.
   *
   * @example
   * ```ts
   * warehouseBoard
   *   .join(Order, {
   *     warehouseChanged(draft, event, ctx) {
   *       if (draft.id === event.payload.previousWarehouseId) ctx.unsubscribeFrom(Order, event.aggregateId);
   *       if (draft.id === event.payload.warehouseId) ctx.subscribeTo(Order, event.aggregateId);
   *     }
   *   })
   *   .joinRight(Order, { warehouseChanged: event => event.payload.warehouseId })
   *   .deduplication({ strategy: 'own_record' })
   *   .build();
   * ```
   */
  joinRight<TAggregate extends { aggregateType: string }>(
    aggregate: TAggregate,
    selectors: ProjectionCandidateSelectors<NoInfer<TAggregate>>
  ): FluentProjectionBuilder<TState, TCommit, TUnbound>;
  mirror<TAggregate extends MirrorableAggregateConstraint>(
    aggregate: TAggregate & (TUnbound extends true ? unknown : NoInfer<CompatibleMirror<TState, TAggregate>>),
    handlers?: InheritableHandlersForAggregate<MirrorTarget<TState, TAggregate, TUnbound>, TAggregate>
  ): FluentProjectionBuilder<MirrorTarget<TState, TAggregate, TUnbound>, TCommit>;
  hooks(hooks: ProjectionHooks<TState>): FluentProjectionBuilder<TState, TCommit, TUnbound>;
  deduplication(strategy: ProjectionDeduplicationStrategy): FluentProjectionBuilder<TState, true, TUnbound>;
}

/** Only the no-factory overload can infer a new state on its first binding. */
export type FactoryFreeBuilder<TCommit extends boolean = false> = BuilderStage<unknown, TCommit, true> &
  (TCommit extends true ? Pick<ProjectionCommitBuilder<unknown>, 'build' | 'buildCommitDefinition'> : Pick<ProjectionBuilder<unknown>, 'build'>);

export interface ProjectionBuilder<TState, TCommit extends boolean = false> extends BuilderStage<TState, TCommit, false> {
  build(): TCommit extends true ? ProjectionCommitDefinition<TState> : ProjectionDefinition<TState>;
}

export interface ProjectionCommitBuilder<TState> extends ProjectionBuilder<TState, true> {
  /** Compatibility alias for build() after configuring deduplication. */
  buildCommitDefinition(): ProjectionCommitDefinition<TState>;
}
