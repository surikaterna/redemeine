# Testing DX v1 Contracts (Implementation Lock)

This document is the **v1 source of truth** for testing DX contract decisions under **bead `redemeine-t8g.1`** (epic `redemeine-t8g`).

Scope: lock API and behavior expectations for implementation beads. This is a contract for delivery, not a claim that all APIs are already shipped.

---

## Locked decisions (v1)

1. **Typed-first default** across all fixtures (`commandCreators` / `eventCreators` first).
2. **Raw envelope fallback allowed** only for boundary/replay/interoperability tests.
3. **`testAggregate` uses Given/When/Then flow** with deterministic hydration from events.
4. **`testSaga` invoke APIs are phase-safe** (compile-time token constraints + runtime guard errors).
5. **`testProjection` returns state and ordered Immer patches** for assertions.
6. **`createTestDepot` is a thin orchestration layer** over existing runtime components.
7. **Failure semantics are explicit and stable** (named reasons for runtime fixture failures).
8. **Downstream implementation beads must conform** to this document and acceptance matrix.

---

## Public API surface contracts (v1)

> Contract notation below defines required shape/semantics for implementation.

### `testAggregate`

```ts
testAggregate(aggregate)
  .given(events)
  .when(command)
  .expectEvents(expected)
  .expectState(matcherOrState);
```

Contract expectations:
- `given(...)` hydrates aggregate deterministically from prior events.
- `when(...)` executes exactly one command attempt.
- Event assertions compare emitted domain events from the `when` phase only.
- Use `expectNoEvents()` for an empty result or `expectError(ErrorClass, message?)` for a failed command.
- `expectState(...)` asserts post-command state snapshot.

### `testSaga`

```ts
const flow = testSaga(saga).withState(initial);
await flow.receiveEvent(event);
flow.expectState(expected).expectIntents(intents);
// For a queued request, simulate a response or use invokeError(errorToken, error).
const result = await flow.invokeResponse(responseToken, response);
if (!result.ok) expect(result.reason).toBe(expectedReason);
```

Contract expectations:
- This is a standalone fixture. Deliver each event explicitly and inspect the latest intents; the depot does not route them.
- Tokens passed to `invokeResponse` / `invokeError` must be phase-valid (typed constraint).
- Runtime dequeue for repeated token invocations is FIFO.
- Invocation failures return `ok: false` with `unknown_token`, `queue_empty`, `token_not_defined` or `handler_not_registered`. An unmatched `receiveEvent` rejects.

### `testProjection`

```ts
const { state, patches } = testProjection(projection).withState(initial).applyEvent(event);
expect(state).toEqual({ total: 50 });
expect(patches).toEqual([{ op: 'replace', path: ['total'], value: 50 }]);
```

Contract expectations:
- This handler-only fixture applies one matching primary or join handler and then `afterEach` on the same draft. It does not route by identity or subscriptions. Unmatched events leave state unchanged, skip the hook and return no patches.
- Initial state factories, handlers and hooks must be synchronous, non-generator functions. An invalid initial state prevents fixture creation. `inherit.extend` checks the inherited result before invoking the extension. A rejected callback does not commit draft changes.
- Assert the returned state and ordered Immer patches directly. Paths are arrays of string or numeric segments, not JSON Pointer strings.

### `createTestDepot`

```ts
const depot = createTestDepot(options);

await depot.dispatch(command);
await depot.waitForIdle();
const view = await depot.projections.get(projection, id);
```

Contract expectations:
- In-memory command → event → projection flow is deterministic.
- `waitForIdle()` drains scheduled work for predictable assertions.
- The asynchronous lookup returns the projected state or `null` for a missing view.
- Nonempty `sagas` registrations throw at construction. Use `testSaga` separately.

---

## Behavioral semantics and failure semantics

- Fixtures are deterministic for identical Given/When inputs.
- Assertion failures must clearly indicate phase (`given`, `when`, `then`) and mismatch.
- Runtime guard failures should be machine-checkable with stable reason codes.
- No implicit retries or hidden async side effects in fixture APIs.

---

## Typed-first default + raw-envelope fallback policy

Default policy:
- Prefer typed builders from aggregate/saga/projection surfaces.
- Examples and docs should lead with typed command/event construction.

Fallback policy (allowed, explicit):
- Raw envelopes are permitted for boundary coverage:
  - replay/import regression tests,
  - malformed payload/interop scenarios,
  - legacy stream compatibility checks.
- Raw mode must not weaken typed-first defaults in primary examples.

---

## Acceptance matrix (downstream bead mapping)

| Bead | Required alignment to this contract |
| --- | --- |
| `redemeine-t8g.2` | Implements `testAggregate` fluent API + deterministic Given/When/Then behavior and error/event/state semantics. |
| `redemeine-t8g.3` | Returns `testProjection` state and ordered Immer patches. |
| `redemeine-t8g.4` | Implements phase-safe `testSaga` invoke typing + runtime reasoned failures/FIFO semantics. |
| `redemeine-t8g.5` | Implements `createTestDepot` v1 dispatch/waitForIdle/query deterministic orchestration. |
| `redemeine-t8g.8` | Ensures docs/recipes reflect typed-first defaults and raw-envelope fallback policy. |
| `redemeine-t8g.9` | Verifies acceptance tests and quality gates against these locked v1 contracts. |

---

## Non-goals / deferred scope

- Not defining v2 ergonomics or alternate fluent DSL variants.
- Not promising full production-runtime parity for all edge scheduling cases in v1.
- Not expanding raw-envelope flows into first-class primary examples.
- Not locking benchmark thresholds in this document (covered separately).

---

## Benchmark baseline policy (v1)

- Benchmark collection for testing DX is **informational-only** in v1.
- The benchmark command must report:
  - elapsed time,
  - assertion volume,
  - lightweight run metadata (runtime/platform/timestamp).
- CI benchmark execution is **non-blocking** and must not fail merge decisions.
- v1 benchmark output establishes trend data only; hard performance gates are a follow-up decision after baseline stability is observed.
