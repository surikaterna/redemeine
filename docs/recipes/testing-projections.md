# Testing Projections

> Contract reference: see [Testing DX v1 Contracts](/docs/architecture/testing-dx-v1-contracts) for locked fixture API and semantics under bead `redemeine-t8g.1`.
> See also: [Testing Pyramid (Typed-First)](/docs/recipes/testing-pyramid) for fixture layering, typed-first policy, and allowed raw-envelope fallback cases.

Use this recipe when you want fast, deterministic tests for projection behavior.

## 1) Build with `createProjection`

```ts
import { createProjection } from '@redemeine/projection';

const invoiceSummary = createProjection<{
  total: number;
  orderIds: string[];
}>('invoice-summary', () => ({ total: 0, orderIds: [] }))
  .from(invoiceAgg, {
    'invoice.created': (state, event, ctx) => {
      state.total = event.payload.amount;
      ctx.subscribeTo(orderAgg, event.payload.orderId);
    }
  })
  .join(orderAgg, {
    'order.shipped': (state, event) => {
      state.orderIds.push(event.aggregateId);
    }
  })
  .build();
```

## 2) Projection inference model (`.from()` + `.join()`)

- Handler keys in `.from()` and `.join()` are inferred from the actual aggregate event map.
- `event.payload` is inferred per handler key, so payload fields are type-safe without manual casts.
- `event.type` narrows to the selected handler key and may include the aggregate’s canonical scoped event type (for example, `'created' | 'invoice.created.event'`).

Handler keys from a typed aggregate, including mounted aliases such as
`lines:qtyUpdated`, are resolved when the projection is built. For raw handler
maps or structural sources without an event-name map, the fixture, depot, and
native workers select the first own function. For `Order.changed.event` the
order is `Order.changed.event`, `changed`, `Order.changed`, then `changed.event`.
The fixture and depot used to prefer `changed.event` over the other fallbacks.
Avoid registering multiple raw aliases for the same event. Native join selectors
are looked up only at the winning handler key.

Example (`.from()` + `.join()`):

```ts
const projection = createProjection<{ seen: string[] }>('projection', () => ({ seen: [] }))
  .from(invoiceAgg, {
    created: (state, event) => {
      // event.type: 'created' | 'invoice.created.event'
      state.seen.push(event.type);
      state.seen.push(event.payload.id);
    }
  })
  .join(orderAgg, {
    shipped: (state, event) => {
      // event.type: 'shipped' | 'order.shipped.event'
      state.seen.push(event.type);
      state.seen.push(event.payload.invoiceId);
    }
  })
  .build();
```

## 3) `.from()` / `.join()` lifecycle semantics

- `.from()` is the **owner stream**. Events from this aggregate can create or update documents.
- A plain `.join()` routes to subscribed targets. Use `ctx.subscribeTo(joinAgg, joinAggregateId)` to attach the current target. Without members or selector candidates there is no work.

## 4) Identity override example

Default routing uses `event.aggregateId`. Override it when your projection document id differs:

```ts
const byCustomer = createProjection<{ invoices: number }>('customer-summary', () => ({ invoices: 0 }))
  .from(invoiceAgg, {
    'invoice.created': (state) => {
      state.invoices += 1;
    }
  })
  .identity((event) => `customer-${event.payload.customerId as string}`)
  .build();
```

## 5) Unit-test handlers as pure functions (Immer)

You can test a handler without runtime/store setup:

```ts
import { produce } from 'immer';

const state = { total: 0 };
const event = { payload: { amount: 125 } };

const onInvoiceCreated = (draft: { total: number }, evt: { payload: { amount: number } }) => {
  draft.total = evt.payload.amount;
};

const next = produce(state, (draft) => {
  onInvoiceCreated(draft, event);
});

// next.total === 125
// state.total === 0 (unchanged)
```

## 6) Standalone reader cursors

`EventStoreCatchUpSubscription` returns events strictly after `fromCursor.sequence`. `nextCursor` points to the last **returned** event, not the next sequence. Empty reads leave it unchanged. This adapter does not track hosted delivery or switch consumers to live MQ.

## 7) Test routing and replay separately

- **Indexed reverse routing:** `reverseSemanticsContract` and `createReverseSemanticsContract` describe adds and removes. Relink with a remove and an add, not a replace. Test missing reverse targets and missing-link removal as router warnings in `packages/projection-router-core/test/createProjectionRouter.test.ts`. Raw indexed `reverseSubscribeStreams` is not a hosted registration option.
- **Hosted membership:** Test `context.unsubscribeFrom` against two subscribers. Only the acting target should detach. An absent edge is a no-op; a saved membership pointing to a missing view is a terminal error, not warn-and-skip.
- **Hosted replay:** Redeliver a commit after membership changes. Covered targets skip it; a newly eligible target without coverage can apply it. Exercise both progress placements and failed publication with `pnpm exec jest --runInBand greenfieldRestart greenfieldMembership greenfieldOutcomes`.

## 8) Projection runtime v3 operations and release gates

Use the [operational runbook and release gates](/docs/architecture/projection-runtime-vnext-runbook) for the mandatory checklist, integration matrix and worker-lite limitations. For a known hosted gap, follow the [explicit offline recovery procedure](../architecture/greenfield-projection-service.md#owner-lifecycle-and-proof). Never infer a missing interval from a target marker.
