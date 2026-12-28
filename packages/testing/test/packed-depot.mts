import type { Event } from '@redemeine/kernel';
import assert from 'node:assert/strict';
import { createAggregate } from '@redemeine/aggregate';
import { createProjection, type ProjectionBuilder, type ProjectionCommitBuilder } from '@redemeine/projection';
import { createSaga } from '@redemeine/saga';
import { createTestDepot, testProjection, testSaga } from '@redemeine/testing';

const invoiceAggregate = createAggregate('invoice', { total: 0 })
  .events({
    created(state, event: Event<{ amount: number }>) {
      state.total += event.payload.amount;
    }
  })
  .commands((emit) => ({ create: (_state, payload: { id: string; amount: number }) => emit.created({ amount: payload.amount }) }))
  .build();
const invoiceProjection = createProjection('invoices').mirror(invoiceAggregate).build();
function wrap<T>(init: () => T): ProjectionBuilder<T> {
  return createProjection('wrapped', init);
}
function wrapCommit<T>(init: () => T): ProjectionCommitBuilder<T> {
  return createProjection('wrapped', init).deduplication({ strategy: 'own_record' });
}
function wrapView<T extends { total: number }>(init: () => T): ProjectionBuilder<T> {
  return createProjection('view', init);
}
function wrapCommitView<T extends { total: number }>(init: () => T): ProjectionCommitBuilder<T> {
  return createProjection('view', init).deduplication({ strategy: 'own_record' });
}
const text = createAggregate('text', { title: '' }).build();
function invalidMirrors(source: typeof invoiceAggregate | typeof text) {
  // @ts-expect-error A bound factory cannot masquerade as the factory-free overload.
  const rebound: ReturnType<typeof createProjection> = wrap<unknown>(() => ({}));
  // @ts-expect-error A generic wrapper cannot turn unknown into a factory-free stage.
  wrap<unknown>(() => ({})).mirror(invoiceAggregate);
  // @ts-expect-error A commit builder is bound too.
  wrapCommit<unknown>(() => ({})).mirror(invoiceAggregate);
  // @ts-expect-error The view lacks title for one possible source.
  wrapView(() => ({ total: 0 })).mirror(source);
  type Locked = { locked: true; total: 0 } | { locked: false; total: number };
  // @ts-expect-error A write to total could invalidate the locked branch.
  wrapCommitView<Locked>(() => ({ locked: true, total: 0 })).mirror(invoiceAggregate);
}
const extended = wrapCommitView(() => ({ total: 0, audit: '' }))
  .hooks({
    afterEach(draft) {
      draft.audit = draft.total.toFixed();
    }
  })
  .mirror(invoiceAggregate)
  .buildCommitDefinition();
const root = createProjection('fork');
root.initialState(() => ({ audit: '' }));
root.mirror(text).hooks({
  afterEach(draft) {
    draft.title = draft.title.toUpperCase();
  }
});
const sibling = root.mirror(invoiceAggregate).build();
assert.equal(sibling.initialState('x').total.toFixed(), '0');
const payload = { amount: 50 };
const { type } = invoiceAggregate.eventCreators.created(payload);
const event = { type, payload, aggregateType: invoiceAggregate.aggregateType, aggregateId: 'invoice-1', sequence: 1, timestamp: '2026-01-01T00:00:00Z' };
assert.equal(testProjection(extended).applyEvent(event).state.audit, '50');
assert.equal(testProjection(sibling).applyEvent(event).state.total, 50);
const { state, patches } = testProjection(invoiceProjection).withState({ total: 0 }).applyEvent(event);
assert.equal(state.total, 50);
assert.deepEqual(patches, [{ op: 'replace', path: ['total'], value: 50 }]);
const invoiceDepot = createTestDepot({ aggregates: [invoiceAggregate], projections: [invoiceProjection] });
await invoiceDepot.dispatch(invoiceAggregate.commandCreators.create({ id: 'invoice-1', amount: 50 }));
await invoiceDepot.waitForIdle();
assert.deepEqual(await invoiceDepot.projections.get(invoiceProjection, 'invoice-1'), { total: 50 });

const invoiceSaga = createSaga<{ seen: number }>({ identity: { namespace: 'test.invoice', name: 'tracker', version: 1 } })
  .initialState(() => ({ seen: 0 }))
  .on(invoiceAggregate, {
    created(state) {
      state.seen++;
    }
  })
  .build();
const flow = testSaga(invoiceSaga);
await flow.receiveEvent(event);
flow.expectState({ seen: 1 }).expectIntents([]);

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
