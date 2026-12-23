# Projection Runtime v3: Operational Runbook and Release Gates

For hosted Rabbit/Mongo, follow the [single-owner ADR](projection-runtime-simplicity.md) and [hosted recovery procedure](#hosted-recovery-and-incident-evidence). The v3 adapter controls below preserve historical qualification and incident guidance, not requirements to restore retired capabilities.

Related references:

- [Retired joined projection cutover (redemeine-zz6h)](/docs/architecture/joined-projection-cutover)

- [Projection Runtime v3 Contracts and Invariants](/docs/architecture/projection-runtime-v3-contracts-and-invariants)
- [Projection Runtime v3 Crash/Chaos Safety Matrix](/docs/architecture/projection-runtime-v3-crash-chaos-safety-matrix)
- [Real MongoDB 6 and 8 qualification](./projection-p1-qualification.md#real-mongodb-compatibility-matrix)

## Scope and non-goals

- Scope: operations and release readiness for projection runtime vNext semantics and runtime guarantees.
- Non-goal: changing runtime/store behavior from this runbook.

## Frozen semantics (must not drift)

These semantics are frozen and must be treated as release invariants:

1. `.join` remains unchanged for projection state updates.
2. Raw `reverseSubscribeStreams` support retired with the indexed coordinator. This is not a public `createProjection` method; greenfield registration rejects it.
3. `context.unsubscribeFrom` is supported.
4. Do not depend on indexed scalar reassignment, reverse relinking or missing-target/link diagnostics.
5. Hosted joins maintain a set of recipients. An unsubscribe removes only the acting target; removing an absent edge is a no-op. An empty recipient set is valid. A **persisted membership pointing to a missing view is terminal**: pause processing, preserve the evidence and investigate. Do not silently skip or recreate that view.

Operational implication: any future change proposal that violates one of the above requires explicit design review and a new bead, not an implementation-side interpretation.

## Runtime guarantees by execution path

Automatic EventStore polling and handoff to live MQ have been retired. `EventStoreCatchUpSubscription` remains a standalone reader adapter. Its exclusive cursor is not a hosted checkpoint or evidence of delivery. The indexed Rabbit worker and source-tail poller are also retired. Indexed manual cutover describes standalone Mongo controls, not Rabbit admission, automatic reconnect catch-up or a pre-ACK coverage gate. Target-local replay cannot repair overtaken gaps.

- **Hosted Rabbit/Mongo:** Each definition atomically commits its affected views, membership changes, target progress and optional history. ACK only after every applicable definition has definitively succeeded, including proven no-work outcomes. Earlier definitions can remain committed if a later one fails.
- **Hosted replay:** Recompute recipients and check progress for each target and source within its projection generation, whether stored inline or separately. Covered targets skip the commit, but a newly eligible uncovered recipient can apply it. No delivery-wide marker or history receipt suppresses the entire replay.
- **Indexed and v3 adapter controls:** Use the configured store's atomic write and dedupe contracts. The B7Y controls below apply to adapters implementing them, not to the hosted owner's recovery protocol. Indexed recording and receipt rules do not apply to hosted history.

## B7Y contract map (historical adapter evidence)

This runbook operationalizes the following B7Y contracts/tests and keeps guidance transport-agnostic (no broker-specific implementation details):

- B7Y-01: ack barrier contract (ack only after durable fanout publish confirmation)
- B7Y-02: poison classification and action model
- B7Y-03: shard checkpoint/lease ownership model
- B7Y-04: durable dedupe policy and retention boundaries
- B7Y-05: hydration modes and `_projection.status` metadata contract
- B7Y-06: shadow rebuild generation lifecycle and cutover/rollback contract
- B7Y-07: store OCC semantics and deterministic failure taxonomy
- B7Y-10: conformance test coverage for B7Y-01..04
- B7Y-11: conformance test coverage for B7Y-05..07
- B7Y-12: this runbook + crash/chaos matrix publication

## Durable vs in-memory boundaries

The following boundaries are mandatory for incident triage and recovery:

| Domain | Durable state (survives restart/crash) | In-memory state (ephemeral) | Operational expectation |
|---|---|---|---|
| Delivery safety | Ack barrier outcomes and durable publish evidence via transport adapter contract | In-flight delivery attempts, retry timers | Recovered workers may replay in-flight deliveries; no data loss if durable ack barrier contracts are honored |
| Poison handling | Poison classification/action policy and dead-letter/retry outcomes recorded by adapter/store boundary | Local parsing buffers and transient decode context | Crashes must not convert poison into silent success; policy remains deterministic after restart |
| Shard ownership/checkpoint | Lease owner token/epoch and shard checkpoint progress in durable store | Active lease heartbeats and local scheduling queues | Lease churn or process death is recovered by takeover from persisted lease/checkpoint |
| Dedupe | Dedupe keys/retention markers in projection store | Hot dedupe cache/lookups | On restart, suppress reapplication for keys covered by retained durable markers |
| Hydration/rebuild status | `_projection.status` metadata (`hydrating`, `ready`, `rebuilding`, `failed`) and generation references | In-progress hydration buffers and local rebuild executors | Status must remain externally observable across crashes and resumes |
| OCC | OCC preconditions and failure category (`conflict`/`transient`/`terminal`) in write outcomes | Queue-local retry bookkeeping | Retry from fresh state only for known retryable outcomes; terminal failures do not loop |
| Hosted projection changes | Optional application history | Event-level patch planning during reduction | History commits with views, membership and target progress |

### Recording projection changes

See [optional history](greenfield-projection-contract.md#optional-history). The [Mongo source-turn adapter](mongo-source-turn-retirement.md) is retired. Application history is not a source-wide replay barrier.

Each record groups a source application’s target revisions and ordered per-event RFC 6902 `add`, `remove`, and `replace` patches. Existing documents retain Immer’s nested and array paths, encoded as escaped JSON Pointers. The synchronous `afterEach` uses the same Immer draft as the handler; Immer captures their combined change, not a separate hook patch. Mutate plain object or array fields directly. A draft or draft-valued child cannot be passed to `structuredClone` or retained after the callback. Creation is one root `add` including defaults and hook effects. For an existing target, an empty Immer capture records a `noop`; assigning a fresh object with equal contents can legitimately record an `update` with a `replace` even if Mongo finds no state delta and writes only metadata. Root removal is not supported.

Hooks follow the same draft and value semantics as handlers. Existing `Map` and `Set` values are not supported as Immer collection drafts (the worker does not enable MapSet). Collections newly assigned in the recipe are raw values and may be mutable, but are not portable JSON. **Portable JSON is the supported recording domain**, including when diagnostics are off. It excludes collections, negative zero, BSON-specific values and ambiguous keys/shapes such as own `__proto__` fields. Use portable JSON for hosted views even when recording is disabled.

Handlers and hooks in this path must edit only the draft, synchronously. Treat `original(draft)` and `current(draft)` as read-only. Do not retain or mutate draft, baseline, result, or patch references after handoff. Once you assign an external mutable object to the draft, transfer ownership: finish edits within the recipe and do not mutate it through another alias afterward. Trusted callers must leave snapshot and request payloads unchanged. Adversarial plugins are not supported. These are caller obligations, not properties enforced by freezing.

See the [hosted service guide](greenfield-projection-service.md#delivery-limits-and-settlement) for mutation, capacity and transaction resolution limits.

## Hosted recovery and incident evidence

Follow the [owner lifecycle and proof procedure](greenfield-projection-service.md#owner-lifecycle-and-proof) and [explicit recovery contract](greenfield-projection-contract.md#rabbit-failure-and-explicit-recovery). Record the owner and pause reason, source and commit identity, affected definition and targets, durable progress, write outcome and Rabbit settlement or dead-letter evidence.

**Hosted poison handling is fixed.** Malformed, over-`maxMessageBytes` or wrong-partition input never reaches the engine. Attempt one individual non-requeue NACK and check the configured DLX route. A terminal failure on a **valid** commit pauses processing before the same NACK attempt; preserve the notification for recovery. Retry exhaustion and unresolved mutations pause without settlement. If settlement throws, record uncertainty and never settle that delivery again.

1. **Uncertain mutation:** Stop admission. Do not ACK, restart, replay or release ownership while the original operation could still publish or its effect is unknown. Preserve the session and follow the [unknown outcome procedure](greenfield-projection-service.md#unknown-outcome-or-lost-identity). Broker redelivery and marker reads are not proof. Stay offline if proof is unavailable.
2. **Safe retry:** Once the outcome is definitive and retry is permitted, start at the first definition with fresh snapshots. Do not undo earlier commits or let later deliveries overtake the failed one. Record which targets applied or skipped the replay.
3. **Known gap or terminal processing failure:** Keep admission paused. Investigate the cause and establish the source and missing interval independently of target markers. Use `recover` to drain and validate the bounded complete interval before offline application. Recovery does not ACK notifications. A failed interval leaves the owner paused. Never lower markers to repair an overtaken gap; if continuity cannot be proven, rebuild a fresh generation from ordered complete history.
4. **Resume:** After all required intervals succeed and continuity is established, explicitly call `resumeRecovered()` then `start()`. Preserve interval and decision records across handoff. A new owner must inherit any outstanding pause. Record the normal processing and settlement outcome of redelivered notifications.

## Alerts and diagnostics triage

For the v3 adapter playbooks below, capture evidence for the affected contracts:

- Check store availability and transaction health first. Record atomic write failures, retry counts, OCC categories and durable dedupe evidence. Missing required dedupe persistence blocks release.
- Compare indexed routing metadata and persisted recipients with the expected targets to investigate routing drift; do not classify inconsistent hosted membership as a warning.
- Compare poison class counts and retry, dead-letter or drop decisions with the configured policy.
- For sharded adapters, record lease handoff times, owners and checkpoint progression before and after the incident.

## Recovery playbooks by failure mode (B7Y-01..12 aligned)

### Playbook A: Crash/restart during normal live processing

1. Stop affected adapter workers and capture the delivery identity, durable progress and settlement evidence. For hosted incidents use [hosted recovery](#hosted-recovery-and-incident-evidence) instead.
2. Confirm latest durable commit outcome and dedupe marker progression.
3. Restart worker(s) without mutating checkpoints manually.
4. Verify replay resumes and duplicate apply is suppressed by durable dedupe.
5. Confirm ack/nack decisions remain consistent with barrier contract (B7Y-01, B7Y-04).

### Playbook B: Poison/invalid payload spike

The class-based policy below is historical adapter guidance only. For hosted deliveries use [fixed rejection and recovery](#hosted-recovery-and-incident-evidence).

1. Sample recent nack decisions and classify by poison class.
2. Verify policy action for each class (retry/dead-letter/drop) is deterministic.
3. Confirm no poison class is accidentally acked as success.
4. If upstream schema drift is confirmed, isolate producer release and keep consumer policy unchanged until compatibility fix lands.
5. Re-run conformance-focused suites when patching policy boundaries (B7Y-02, B7Y-10).

### Playbook C: Lease churn or checkpoint takeover instability

1. Compare expected shard owner distribution vs current lease ownership.
2. Confirm checkpoints remain monotonic across owner transitions.
3. If churn is excessive, reduce parallel restarts and stabilize lease renewal cadence.
4. Resume normal scaling only after shard takeover behavior is deterministic.
5. Validate with conformance evidence for shard lease/checkpoint scenarios (B7Y-03, B7Y-10).

### Playbook D: OCC conflict/transient failures

1. Partition failures by category (`conflict`, `transient`, `terminal`).
2. Verify retries use fresh state. Do not retry an unresolved write.
3. Verify terminal categories do not spin in infinite retry loops.
4. Confirm state converges after retries.
5. Validate with store conformance tests for OCC semantics (B7Y-07, B7Y-11).

### Playbook E: Hydration/rebuild interrupted near cutover

1. Capture `_projection.status` and current generation before any restart.
2. Determine whether generation is `rebuilding`, `ready`, or rollback-ready.
3. Resume rebuild/hydration; do not force cutover without readiness criteria.
4. If cutover failed, execute rollback-safe switch path and preserve evidence.
5. Confirm status transitions remain valid (`hydrating` -> `ready` -> `rebuilding`/`failed`) and test-matched (B7Y-05, B7Y-06, B7Y-11).

## Rollback and recovery expectations

For checkpoint-based adapters, stop consumers, preserve checkpoints and retained dedupe markers, and confirm the previous artifact can read the durable state before rollback. Verify restart from the persisted position and suppression of covered duplicates. Do not edit checkpoints manually.

For hosted deployments, changing binaries cannot resolve an uncertain write or clear an outstanding pause. Follow [hosted recovery](#hosted-recovery-and-incident-evidence) before allowing delivery.

## Package boundary guardrail (hard release gate)

`@redemeine/projection` is definition-only and **must not depend on runtime packages**.

- The private `@redemeine/projection-runtime` v1 workspace has been removed. The boundary check prevents reintroducing the package, its dependencies, or imports in source and tests.
- Production/runtime consumers must import v3 package entrypoints directly:
  - `@redemeine/projection-worker-core`
  - `@redemeine/projection-runtime-core`
  - `@redemeine/projection-runtime-store-inmemory`
  - `@redemeine/projection-runtime-store-mongodb`

Forbidden dependency direction:

- `@redemeine/projection` -> `@redemeine/projection-runtime-core`
- `@redemeine/projection` -> `@redemeine/projection-runtime-store-inmemory`
- `@redemeine/projection` -> `@redemeine/projection-runtime-store-mongodb`

Enforcement command:

```bash
pnpm run check:projection-runtime-boundaries
```

## Validation matrix (RT3-13)

Run these focused suites from the repository root before full workspace verification.

| Matrix area | Command | Expected evidence |
|---|---|---|
| Hosted membership and replay | `pnpm exec jest --runInBand greenfieldRestart greenfieldMembership greenfieldOutcomes` | Target-specific detach, rejection of raw reverse streams, failed publication and target-local retry across restarts |
| Lane ordering | `pnpm --dir packages/projection-worker-core run test` | Overlapping target lanes serialize while independent lanes can proceed |
| Unified transactions | `pnpm run test:projection-mongo-real` | Commit retry, history rollback, portable BSON and rejection before mutation. [Mongo V3 watermarks retired](mongo-v3-retirement.md). |
| Cross-package integration | `pnpm exec jest packages/projection/test/runtime-v3-validation-matrix.integration.test.ts --config jest.config.js` and `pnpm run test:projection-mongo-real` | Two matrix cases with the replica set: unified authored fanout, replay and ordered commits in memory and on live MongoDB |
| Hosted delivery and recovery | `pnpm run test:projection-greenfield` | Real Rabbit/Mongo delivery and recovery checks. Progress is target-local, not a polling cutover checkpoint. |

## Release gate checklist (commands + evidence)

All gates below are required for release sign-off.

### Gate A: Documentation/build integrity

Command:

```bash
pnpm run docs:build
```

Evidence to capture:

- Command exit status `0`.
- Build output snippet showing successful docs build completion.

### Gate B: Workspace verification

Command:

```bash
pnpm run verify:workspace
```

Evidence to capture:

- Exit status and package-level summary.
- Any unrelated baseline failures must be explicitly listed with package names.

### Gate C: Package boundary enforcement

Command:

```bash
pnpm run check:projection-runtime-boundaries
```

Evidence to capture:

- Exit status `0`.
- Output indicating no projection -> runtime dependency violations.
- Output confirming package boundaries, including no reintroduction of the retired v1 workspace or its usage.

### Gate D: Principles lint

Command:

```bash
pnpm run lint:principles
```

Evidence to capture:

- Exit status `0`.
- Output confirming no principle violations.

### Gate E: Projection package validation

Commands from the repository root:

```bash
pnpm exec jest packages/projection/test --config jest.config.js
pnpm run test:projection-consumer-types
```

Evidence to capture:

- Jest totals and runtime behavior: the builder accepts both progress placements and rejects a blank reason for `none`.
- `pnpm run test:projection-consumer-types` checks the installed declarations: `none` requires `duplicateEffects: 'acknowledged'`. Jest does not enforce this type constraint.

### Gate F: Mongo store runtime validation

Command:

```bash
pnpm exec jest packages/projection-runtime-store-mongodb/test --config jest.config.js
```

Evidence to capture:

- Total tests passed/failed.
- Confirmation failure/restart scenarios pass.

### Gate G: Runtime core type safety

Command:

```bash
pnpm exec tsc -p packages/projection-runtime-core/tsconfig.json --noEmit --ignoreDeprecations 5.0
```

Evidence to capture:

- Exit status `0`.
- No type errors in runtime core package.

### Gate H: Mongo store type safety

Command:

```bash
pnpm exec tsc -p packages/projection-runtime-store-mongodb/tsconfig.json --noEmit --ignoreDeprecations 5.0
```

Evidence to capture:

- Exit status `0`.
- No type errors in mongodb store package.

## Sign-off template

Use this for release gate evidence logging:

- Bead: `<bead-id>`
- Commit: `<hash>`
- Gate A (`docs:build`): pass/fail + output snippet
- Gate B (`verify:workspace`): pass/fail + summary counts
- Gate C (`check:projection-runtime-boundaries`): pass/fail + output snippet
- Gate D (`lint:principles`): pass/fail + output snippet
- Gate E (`projection tests`): pass/fail + summary counts
- Gate F (`mongodb tests`): pass/fail + summary counts
- Gate G (`runtime-core tsc`): pass/fail
- Gate H (`mongodb-store tsc`): pass/fail
- Execution path and replay evidence: standalone store requests and their outcomes; for hosted qualification, target progress, recovery interval, pause/resume decisions and settlement outcomes
- Notes: alerts, warnings, or deviations
