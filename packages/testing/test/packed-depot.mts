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

// Structural definitions can carry non-enumerable own callbacks alongside enumerable aliases.
const exact = createProjection('exact', () => ({ direct: 0, joined: 0 }))
  .from(account, {
    opened(state) {
      state.direct++;
    }
  })
  .join(order, {
    changed(state) {
      state.joined++;
    }
  })
  .joinRight(order, { changed: () => 'selected' })
  .build();
const direct = exact.fromStream.handlers;
const joined = exact.joinStreams![0]!;
const selectors = joined.candidateSelectors!;
const wrong = () => {
  throw new Error('bare alias won over a hidden exact callback');
};
Object.defineProperty(direct, 'Account.opened.event', { enumerable: false });
direct.opened = wrong;
Object.defineProperty(joined.handlers, 'Order.changed.event', { enumerable: false });
joined.handlers.changed = wrong;
const hiddenSelectors = { ...selectors, changed: wrong };
Object.defineProperty(hiddenSelectors, 'Order.changed.event', { enumerable: false });
joined.candidateSelectors = hiddenSelectors;
const callbacks = createTestDepot({ aggregates: [account, order], projections: [exact] });
await callbacks.dispatch(account.commandCreators.open({ id: 'selected' }));
await callbacks.dispatch(order.commandCreators.change({ id: 'other' }));
assert.deepEqual(await callbacks.projections.get(exact, 'selected'), { direct: 1, joined: 2 });
assert.equal(await callbacks.projections.get(exact, 'other'), null);
