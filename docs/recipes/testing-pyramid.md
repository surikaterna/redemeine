# Testing Pyramid (Typed-First) for `@redemeine/testing`

> Contract reference: [Testing DX v1 Contracts](/docs/architecture/testing-dx-v1-contracts) (bead `redemeine-t8g.1`) is the source of truth for v1 signatures and behavior.

Use this page as a quick map for **which fixture to use first**, with a typed-first default.

## Pyramid layers (fastest to broadest)

1. **`testAggregate`** (most focused)
   - Validate one aggregate command path with Given/When/Then semantics.
   - Assert emitted events, errors, and resulting state.
2. **`testSaga`**
   - Deliver events to a standalone saga and assert state and emitted intents.
   - Simulate responses or errors for queued requests with phase-safe tokens.
3. **`testProjection`**
   - Exercise one synchronous handler without identity or subscription routing. Unmatched events skip `afterEach`.
   - Assert returned state and ordered Immer patches (array paths, not JSON Pointer strings).
4. **Mirage (`createMirage`)**
   - Useful for lightweight aggregate behavior tests against real aggregate surfaces.
   - Good for domain-focused tests when you do not need full fixture orchestration.
5. **`createTestDepot` v1** (broadest in-memory integration)
   - Deterministic in-memory command → event → projection flow.
   - Includes `dispatch`, `waitForIdle`, and projection query surface.
   - Nonempty `sagas` registrations throw. Use `testSaga` separately.

---

## Typed-first default policy

Default to typed domain builders:

- `commandCreators` for commands
- `eventCreators` for events

This keeps tests aligned with your real domain contracts and gives compile-time help for payloads and keys.

### Minimal typed-first examples

```ts
import { testAggregate } from '@redemeine/testing';

testAggregate(orderAggregate)
  .given([
    orderAggregate.eventCreators.created({ customerId: 'c-1' })
  ])
  .when(orderAggregate.commandCreators.confirm({ by: 'user-1' }))
  .expectEvents([
    orderAggregate.eventCreators.confirmed({ by: 'user-1' })
  ]);
```

The following examples share an invoice event. The saga counts invoices without emitting intents, and the projection adds the amount to `total`. Supply the stream fields that a domain event creator does not know.

```ts
import { testProjection, testSaga } from '@redemeine/testing';

const payload = { amount: 50 };
const { type } = invoiceAggregate.eventCreators.created(payload);
const event = {
  type, payload, aggregateType: invoiceAggregate.aggregateType,
  aggregateId: 'invoice-1', sequence: 1, timestamp: '2026-01-01T00:00:00Z'
};
const flow = testSaga(invoiceSaga);
await flow.receiveEvent(event);
flow.expectState({ seen: 1 }).expectIntents([]);

const { state, patches } = testProjection(invoiceProjection).withState({ total: 0 }).applyEvent(event);
expect(state.total).toBe(50);
expect(patches).toEqual([{ op: 'replace', path: ['total'], value: 50 }]);
```

```ts
import { createTestDepot } from '@redemeine/testing';

const depot = createTestDepot({
  aggregates: [invoiceAggregate],
  projections: [invoiceProjection]
});

await depot.dispatch(invoiceAggregate.commandCreators.create({ id: 'invoice-1', amount: 50 }));
await depot.waitForIdle();
expect(await depot.projections.get(invoiceProjection, 'invoice-1')).toMatchObject({ total: 50 });
```

---

## Raw-envelope fallback (allowed, explicit)

Use raw envelopes only when typed builders are not the right tool, including:

- **Boundary** tests (malformed/missing fields, parser guard rails)
- **Replay/import** regression verification for historical streams
- **Negative** protocol/path tests that must bypass normal builders
- **Interop** with legacy or external producers

Keep these tests explicit so typed-first remains the normal contributor path.

### Raw-envelope example (boundary/interop)

```ts
const imported = testProjection(invoiceProjection)
  .withState({ total: 0 })
  .applyEvent({
    type: 'invoice.created.event',
    aggregateType: 'invoice',
    aggregateId: 'invoice-1',
    sequence: 1,
    timestamp: '2026-01-01T00:00:00Z',
    payload: { amount: 50, source: 'legacy-import' }
  });
expect(imported.state).toEqual({ total: 50 });
```

---

## Contributor checklist (typed-first)

- Start at the lowest pyramid layer that proves the behavior.
- Prefer `commandCreators` / `eventCreators` in examples and tests.
- Use `testAggregate` for aggregate invariants before broad integration.
- Use `testSaga` invoke APIs with phase-valid tokens only.
- Use `testProjection` to assert both final state and exact patch order when relevant.
- Use `createTestDepot` for in-memory E2E slices, not as a claim of full worker simulation in v1.
- If using raw envelopes, annotate why (boundary/replay/negative/interop).

## Related recipes

- [Testing Aggregates](/docs/recipes/testing-aggregates)
- [Testing Projections](/docs/recipes/testing-projections)
