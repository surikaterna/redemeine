import type { Event } from '@redemeine/kernel';
import assert from 'node:assert/strict';
import { createAggregate } from '@redemeine/aggregate';
import { createProjection } from '@redemeine/projection';
import { createTestDepot } from '@redemeine/testing';

const order = createAggregate('Order', {})
  .events({ changed: (_state, _event: Event<Record<string, never>>) => {} })
  .commands((emit) => ({ change: (_state, _payload: { id: string }) => [emit.changed({}), emit.changed({})] }))
  .build();
const account = createAggregate('Account', {})
  .events({ opened: (_state, _event: Event<Record<string, never>>) => {} })
  .commands((emit) => ({ open: (_state, _payload: { id: string }) => emit.opened({}) }))
  .build();
const summary = createProjection('summary', () => ({ versions: [] as number[] }))
  .from(account, {
    opened(_state, _event, context) {
      context.subscribeTo(order, 'one');
    }
  })
  .join(order, {
    changed(state, event) {
      state.versions.push(event.sequence);
    }
  })
  .build();
const depot = createTestDepot({ aggregates: [account, order], projections: [summary] });
await Promise.all([depot.dispatch(account.commandCreators.open({ id: 'one' })), depot.dispatch(order.commandCreators.change({ id: 'one' }))]);
await depot.waitForIdle();
const view: { versions: number[] } | null = await depot.projections.get(summary, 'one');
assert.deepEqual(view, { versions: [1, 2] });
