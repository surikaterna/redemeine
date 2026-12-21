import assert from 'node:assert/strict';
import { createProjection, joinInitializer, type JoinSeedPosition, type JoinSeedProvenance } from '@redemeine/projection';
import type { ProjectionChangesRecord, ProjectionSourceCommitStorePort } from '@redemeine/projection-runtime-core';
import { bindJoinSeedReader, type JoinSeedRead } from '@redemeine/projection-worker-core';
import { orderId } from './joinMembershipFixture';
import { createProjection as createPublicProjection } from '../../projection/src';

const Board = {
  aggregateType: 'Board',
  initialState: {},
  pure: {
    eventProjectors: {
      attach: (
        _: unknown,
        _event: {
          payload: { seed?: boolean; detachFirst?: boolean; cancel?: boolean; ids?: string[]; total?: number };
        }
      ) => {}
    }
  }
};
const Order = {
  aggregateType: 'Order',
  initialState: { warehouse: { remaining: [0] } },
  pure: {
    eventProjectors: {
      assign: (_: unknown, _event: { payload: { to: string; amount: number; skip?: boolean } }) => {},
      delta: (_: unknown, _event: { payload: { amount: number } }) => {},
      unlink: () => {}
    }
  }
};
export const OrderProjection = createPublicProjection('OrderProjection', () => ({ booking: { total: 0 } }))
  .from(Order, {
    assign(draft, event) {
      draft.booking.total += event.payload.amount;
    },
    delta(draft, event) {
      draft.booking.total += event.payload.amount;
    }
  })
  .deduplication({ strategy: 'in_document' })
  .build();
const view = joinInitializer(Order, { from: 'projection', projection: OrderProjection });
type ViewInput = ReturnType<typeof OrderProjection.initialState>;
export type State = { total: number; effects: string[] };
export const generation = 'join-init-g1';
export const path = { aggregateType: 'Order', aggregateId: orderId };

function builder(binding: typeof view) {
  return createProjection('boards', (): State => ({ total: 0, effects: [] }))
    .deduplication({ strategy: 'own_record' })
    .from(Board, {
      attach(draft, { payload }, ctx) {
        for (const id of payload.ids ?? [orderId]) {
          if (payload.detachFirst) ctx.unsubscribeFrom(Order, id);
          if (payload.seed) ctx.subscribeTo(binding, id);
          else ctx.subscribeTo(Order, id);
          if (payload.cancel) ctx.unsubscribeFrom(Order, id);
        }
        if (payload.total !== undefined) draft.total = payload.total;
        draft.effects.push('attach');
      }
    })
    .join(Order, {
      assign(draft, event, ctx) {
        if (event.payload.skip) return;
        ctx.subscribeTo(binding, event.aggregateId);
        if (ctx.joinSeedCoverage === 'uncovered' || ctx.joinSeedCoverage === 'unknown') draft.total += event.payload.amount;
        draft.effects.push(`assign:${ctx.joinSeedCoverage ?? 'unseeded'}`);
      },
      delta(draft, event, ctx) {
        if (ctx.joinSeedCoverage !== 'covered') draft.total += event.payload.amount;
        draft.effects.push(`delta:${ctx.joinSeedCoverage ?? 'unseeded'}`);
      },
      unlink(draft, event, ctx) {
        ctx.unsubscribeFrom(Order, event.aggregateId);
        draft.effects.push(`unlink:${ctx.joinSeedCoverage ?? 'unseeded'}`);
      }
    })
    .joinRight(Order, { assign: (event) => event.payload.to })
    .hooks({
      afterEach(draft, event) {
        if (event.type === 'assign' && !event.payload.skip) draft.effects.push(`after:${draft.total}`);
      }
    });
}

export function viewFixture(readOne: (id: string, signal: AbortSignal) => Promise<JoinSeedRead<ViewInput> | null>) {
  return {
    definition: builder(view)
      .onJoinInitialize(view, (draft, seed, info) => {
        assert(Object.isFrozen(seed.booking));
        draft.total = seed.booking.total;
        if (info.coverage === 'uncovered' && info.event.type === 'assign') {
          const amount = info.event.payload.amount;
          if (typeof amount !== 'number') throw new Error('Fixture requires numeric amount.');
          draft.total += amount;
        }
        draft.effects.push(`view:${info.coverage}`);
      })
      .build(),
    reader: bindJoinSeedReader(view, { seedGeneration: 'producer-g1', policy: 'proven', readOne })
  };
}

export function evidence(aggregateId: string, from: 'projection' | 'snapshot', position: JoinSeedPosition): JoinSeedProvenance {
  return {
    ...path,
    aggregateId,
    documentId: aggregateId,
    from,
    seedName: from === 'projection' ? 'OrderProjection' : 'Order',
    seedGeneration: 'producer-g1',
    position
  };
}

export interface Backend<TState = State> {
  store(): ProjectionSourceCommitStorePort<TState>;
  history(): Promise<readonly ProjectionChangesRecord[]>;
}

export async function read(backend: Backend, sourceId: string, ...targetDocumentIds: string[]) {
  const result = await backend.store().loadProjectionSourceCommitSnapshot({
    projectionName: 'boards',
    projectionGeneration: generation,
    joinMembership: 'set-v1',
    joinSeedVersion: 1,
    targetDocumentIds,
    links: [path],
    progressStrategy: 'own_record',
    sourceId
  });
  return { row: result.joinMemberships![0]!, progress: result.ownRecordSequence, states: result.targets.map((target) => target.state) };
}
