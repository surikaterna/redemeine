import { createProjection, joinInitializer, type JoinSeedPosition, type JoinSeedProvenance } from '@redemeine/projection';
import { bindJoinSeedReader } from '@redemeine/projection-worker-core';
import { ORDER, SAIL, type Mode } from './fixture';

const aggregate = { ...ORDER, initialState: { count: 0 }, pure: { eventProjectors: {} } };
const callable = Object.assign(() => undefined, aggregate);
const primary = { ...SAIL, initialState: {}, pure: { eventProjectors: {} } };
const named = createProjection('producer-view', () => ({ metrics: { total: 0 } }))
  .from(callable, {})
  .build();
type State = { id: string; count: number; steps: string[] };
type SeedData = { value: number; position: JoinSeedPosition };

export function seedRegistration(mode: Mode, kind: 'snapshot' | 'projection', read: () => Promise<SeedData | null>) {
  const [strategy, history] = mode;
  const aggregateSource = kind === 'snapshot' ? aggregate : callable;
  const snapshot = joinInitializer(aggregate, { from: 'snapshot' });
  const projection = joinInitializer(callable, { from: 'projection', projection: named });
  const binding = kind === 'snapshot' ? snapshot : projection;
  const builder = createProjection('views', (id): State => ({ id, count: 0, steps: [] }))
    .from(primary, {
      noop: (_draft, _event, context) => context.subscribeTo(binding, ORDER.aggregateId),
      retained(draft, _event, context) {
        draft.count++;
        context.subscribeTo(binding, ORDER.aggregateId);
      },
      cross: (draft, event, context) => {
        const payload = event.payload as { reattach?: boolean; plain?: boolean };
        draft.steps = ['handler'];
        if (payload.reattach) context.unsubscribeFrom(aggregateSource, ORDER.aggregateId);
        if (payload.plain) context.subscribeTo(aggregateSource, ORDER.aggregateId);
        else context.subscribeTo(binding, ORDER.aggregateId);
      },
      plain: (_draft, _event, context) => context.subscribeTo(aggregateSource, ORDER.aggregateId)
    })
    .identity(({ payload }) => payload.targets as string[])
    .join(aggregateSource, {
      amend(draft, event, context) {
        const payload = event.payload as { targets: string[]; reattach?: boolean; plain?: boolean; cancel?: boolean };
        draft.steps = ['handler'];
        if (payload.reattach) context.unsubscribeFrom(aggregateSource, ORDER.aggregateId);
        if (payload.targets.includes(draft.id)) {
          if (payload.plain) context.subscribeTo(aggregateSource, ORDER.aggregateId);
          else context.subscribeTo(binding, ORDER.aggregateId);
        } else context.unsubscribeFrom(aggregateSource, ORDER.aggregateId);
        if (payload.cancel) context.unsubscribeFrom(aggregateSource, ORDER.aggregateId);
      },
      delta(draft, _event, context) {
        draft.steps.push(context.joinSeedCoverage ?? 'plain');
        if (context.joinSeedCoverage !== 'covered') draft.count++;
      }
    })
    .joinRight(aggregateSource, { amend: ({ payload }) => (payload as { targets: string[] }).targets })
    .deduplication({ strategy })
    .hooks({
      afterEach(draft, event) {
        if (event.type !== 'noop' && event.type !== 'retained') draft.steps.push('hook');
      }
    });
  const provenance = (aggregateId: string, position: JoinSeedPosition): JoinSeedProvenance => ({
    ...ORDER,
    aggregateId,
    documentId: aggregateId,
    from: kind,
    seedName: binding.seedName,
    seedGeneration: 'producer-v1',
    position
  });
  const joinSeedReaders =
    kind === 'snapshot'
      ? [
          bindJoinSeedReader(snapshot, {
            seedGeneration: 'producer-v1',
            policy: 'proven',
            async readOne(aggregateId) {
              const row = await read();
              return row && { state: { count: row.value }, provenance: provenance(aggregateId, row.position) };
            }
          })
        ]
      : [
          bindJoinSeedReader(projection, {
            seedGeneration: 'producer-v1',
            policy: 'bestEffort',
            async readOne(aggregateId) {
              const row = await read();
              return row && { state: { metrics: { total: row.value } }, provenance: provenance(aggregateId, row.position) };
            }
          })
        ];
  if (kind === 'snapshot')
    builder.onJoinInitialize(snapshot, (draft, seed, info) => {
      if (info.event.type === 'noop') return;
      draft.steps.push(`seed:${info.coverage}`);
      draft.count = seed.count;
    });
  else
    builder.onJoinInitialize(projection, (draft, seed, info) => {
      if (info.event.type === 'noop') return;
      draft.steps.push(`seed:${info.coverage}`);
      draft.count = seed.metrics.total;
    });
  return {
    definition: builder.build(),
    generation: 'v1',
    viewCollection: 'views',
    joinSeedReaders,
    ...(history && { projectionChanges: 'changes' })
  };
}
