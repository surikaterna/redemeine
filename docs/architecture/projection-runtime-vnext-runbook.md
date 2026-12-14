# Projection Runtime v3: Operational Runbook and Release Gates

This runbook is the operational source of truth for Projection Runtime v3 rollout, verification, and incident response.

Related references:

- [Joined projection manual cutover (redemeine-zz6h)](/docs/architecture/joined-projection-cutover)

- [Projection Runtime v3 Contracts and Invariants](/docs/architecture/projection-runtime-v3-contracts-and-invariants)
- [Projection Runtime v3 Crash/Chaos Safety Matrix](/docs/architecture/projection-runtime-v3-crash-chaos-safety-matrix)
- [Real MongoDB 6 and 8 qualification](./projection-p1-qualification.md#real-mongodb-compatibility-matrix)

## Scope and non-goals

- Scope: operations and release readiness for projection runtime vNext semantics and runtime guarantees.
- Non-goal: changing runtime/store behavior from this runbook.

## Frozen semantics (must not drift)

These semantics are frozen and must be treated as release invariants:

1. `.join` remains unchanged for projection state updates.
2. The indexed runtime supports raw `reverseSubscribeStreams` metadata. This is not a public `createProjection` method; greenfield registration rejects it.
3. `context.unsubscribeFrom` is supported.
4. Indexed reverse relinks use explicit `remove` + `add`, never `replace`. The router warns and skips missing reverse targets or missing links on removal. This is not a general store error policy.
5. Hosted joins maintain a set of recipients. An unsubscribe removes only the acting target; removing an absent edge is a no-op. An empty recipient set is valid. A **persisted membership pointing to a missing view is terminal**: pause processing, preserve the evidence and investigate. Do not silently skip or recreate that view.

Operational implication: any future change proposal that violates one of the above requires explicit design review and a new bead, not an implementation-side interpretation.

## Runtime guarantees by execution path

Automatic EventStore polling and handoff to live MQ have been retired. `EventStoreCatchUpSubscription` remains a standalone reader adapter. Its exclusive cursor is not a hosted checkpoint or evidence of delivery. Indexed manual cutover and shadow generation switching are separate procedures.

- **Hosted Rabbit/Mongo:** Each definition atomically commits its affected views, membership changes, target progress and optional history. ACK only after every applicable definition has definitively succeeded, including proven no-work outcomes. Earlier definitions can remain committed if a later one fails.
- **Hosted replay:** Recompute recipients and check progress for each target and source within its projection generation, whether stored inline or separately. Covered targets skip the commit, but a newly eligible uncovered recipient can apply it. No delivery-wide marker or history receipt suppresses the entire replay.
- **Indexed and v3 adapter controls:** Use the configured store's atomic write and dedupe contracts. The B7Y controls below apply to adapters implementing them, not to the hosted owner's recovery protocol. Indexed recording and receipt rules do not apply to hosted history.

## B7Y contract map (implemented + verified)

This runbook operationalizes the following B7Y contracts/tests and keeps guidance transport-agnostic (no broker-specific implementation details):

- B7Y-01: ack barrier contract (ack only after durable fanout publish confirmation)
- B7Y-02: poison classification and action model
- B7Y-03: shard checkpoint/lease ownership model
- B7Y-04: durable dedupe policy and retention boundaries
- B7Y-05: hydration modes and `_projection.status` metadata contract
- B7Y-06: shadow rebuild generation lifecycle and cutover/rollback contract
- B7Y-07: store OCC semantics and deterministic failure taxonomy
- B7Y-08: cache eviction + requeue on retryable failures; default TTL behavior
- B7Y-09: `microBatch=all` global cross-document commit semantics
- B7Y-10: conformance test coverage for B7Y-01..04
- B7Y-11: conformance test coverage for B7Y-05..09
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
| OCC + cache policy | OCC preconditions and failure category (`conflict`/`transient`/`terminal`) persisted in write outcomes | Worker state cache entries and queue-local retry bookkeeping | Retryable failures evict affected cache and requeue; terminal failures do not loop |
| Global micro-batch (`all`) | Atomic/bulk commit outcome and watermark progression | Batch assembly window and local grouping queue | Crash before commit may replay whole window; crash after commit must not double-apply |
| Commit-native projection changes | Opt-in `projection_changes` records | Event-level patch planning during reduction | Receipts commit with the same document, link, and progress writes |

### Recording projection changes

This section describes the indexed path. For hosted recording, see [optional history](greenfield-projection-contract.md#optional-history).

Set `projectionChanges: 'order_views'` on the coordinator registration `{ definition, generation, projectionChanges }` and the matching entry in the bound queue manifest. Mongo verifies the persisted policy before admission; omission means disabled. `order_views` is the logical target, not the physical feed. Supply a dedicated Mongo `changeCollection` on the same transactional deployment. Recording does not backfill history.

Each record groups a source application’s target revisions and ordered per-event RFC 6902 `add`, `remove`, and `replace` patches. Existing documents retain Immer’s nested and array paths, encoded as escaped JSON Pointers. The synchronous `afterEach` uses the same Immer draft as the handler; Immer captures their combined change, not a separate hook patch. Mutate plain object or array fields directly. A draft or draft-valued child cannot be passed to `structuredClone` or retained after the callback. Creation is one root `add` including defaults and hook effects. For an existing target, an empty Immer capture records a `noop`; assigning a fresh object with equal contents can legitimately record an `update` with a `replace` even if Mongo finds no state delta and writes only metadata. Root removal is not supported.

Hooks follow the same draft and value semantics as handlers. Existing `Map` and `Set` values are not supported as Immer collection drafts (the worker does not enable MapSet). Collections newly assigned in the recipe are raw values and may be mutable, but are not portable JSON. **Portable JSON is the supported recording domain**, including when diagnostics are off. It excludes collections, negative zero, BSON-specific values and ambiguous keys/shapes such as own `__proto__` fields. With diagnostics off, unsupported inputs are not guaranteed to be detected or to replay exactly. Storage of values outside portable JSON is adapter-specific, even with recording off.

Source commits send each target’s authoritative final document plus an optional `statePatch` hint, independently of recording. Adapters may ignore the hint and persist the final document. Mongo falls back to a full-state write when it lacks a proven, safe modifier plan, not merely because a value falls outside strict portable JSON. With recording and diagnostics off, for example, a trusted native write can persist a finalized `-0` with a dotted `$set`. This does not certify the value for recording or other adapters. Recording-disabled turns neither require nor access the feed collection.

For BSON `Date` fields in Mongo projections with recording and portability diagnostics off, **replace the value** in the draft:

```typescript
const old = draft.shipBy;
const next = new Date(old.getTime());
next.setUTCFullYear(2027);
draft.shipBy = next;
```

Legacy full-document writes could persist an in-place Date edit. The commit-native delta path does not track Date setters: `draft.shipBy.setUTCFullYear(2027)` is unsupported and can advance revision and progress without saving the date change, even when the handler also edits a tracked field. For recorded history, store a portable JSON timestamp such as an ISO 8601 string or epoch milliseconds instead of a BSON `Date`.

Diagnostics are runtime options on `createProjectionCommitCoordinator`, independent of the generation's `projectionChanges` setting:

- `stateValidation: { load: true }` checks a loaded target before its first recipe in the turn.
- `stateValidation: { changes: true }` checks the starting state and changed finalized event results, and requests strict adapter verification including ordered replay and patch-value portability, even if history is off. An unproven state hint rejects in this mode.

Both default to off. The trusted Mongo path uses actual Immer captures bound to the exact same-store snapshot and target. It does not deep-freeze or scan fresh decoded state, finalized state, or patch payloads to defend against in-process alias misuse. Strict replay verifies the final document when change diagnostics are enabled or when a recorded request lacks trusted capture proof, including for older whole-member and root replacement records. Invalid history paths reject when checked; unproven write hints are not used for modifiers.

Handlers and hooks in this path must edit only the draft, synchronously. Treat `original(draft)` and `current(draft)` as read-only. Do not retain or mutate draft, baseline, result, or patch references after handoff. Once you assign an external mutable object to the draft, transfer ownership: finish edits within the recipe and do not mutate it through another alias afterward. Trusted callers must leave snapshot and request payloads unchanged. Adversarial plugins are not supported. These are caller obligations, not properties enforced by freezing.

Mongo plans native writes from actual before/after states, pruning identical branches. Fresh turns still read and BSON-decode the whole document. Pinned Immer 11.2.10 avoids the per-event walk of untouched line objects seen in Immer 10.2.0 when a recipe reads one array item and edits another. Array edits may still shallow-copy slots, and Mongo may inspect or serialize the changed array. Mongo does not replay recorded patches as a write proof in the default native path. Writes still fence revision and the observed native write identity, timestamp and absence of a legacy checkpoint. An unchanged target writes only revision, write identity, timestamp and progress metadata. Independent edits can use dotted updates such as `state.lines.1.quantity`; a splice followed by an edit of the moved line can write just `state.lines`. Standalone appends and tail removals can use `$push` or `$pop`. Unsafe paths, roots and oversized modifiers use full writes. Raw requests, foreign or copied snapshots, legacy rows and existing rows without a write identity use a fresh transactional snapshot; a prepare flag or caller hint alone cannot grant native proof. Mongo errors such as BSON size or a collection validator can still reject writes with diagnostics off; transactional writes and receipts are not published partially. Unknown acknowledgments still follow the existing reconciliation rules. `onSourceCommitPatchPlan` reports the attempted mode and bounded reason without target IDs, paths, or values.

Typical **warm executor** Mongo command order (one existing target, no routing links; excludes registry admission, source reads, and coverage):

| Strategy | History | Commands in order | Write operations / transactions |
| --- | --- | --- | --- |
| `in_document` | Off | find target → majority update target | 1 / 0 |
| `own_record` | Off | find target → find progress → update target → update progress → commit | 2 / 1 |
| `own_record` | On | find target → find progress → update target → update progress → conditionally insert receipt → commit | 3 / 1 |

The prepared inline store commit alone is one update command. The two-command executor path is limited to an existing native target, no routing or staged links, and history off. A lost acknowledgment is reconciled by a majority read of the write identity; conflicting or inconclusive evidence is never acknowledged as that invocation. All multi-record writes stay transactional. The two-target `own_record`/history-on example adds one target find and one target update; writes are not batched. A cold store also creates/lists the readiness index and runs a read transaction. Routing-dependent turns still discover links, and retries/expansions reload snapshots. Registry verification, accepted-baseline admission and coverage CAS remain separate; optional metadata-byte warnings can perform a post-commit read. Do not edit native target state outside the revision-fenced writer protocol.

Fresh recorded turns use a unique conditional receipt insert rather than a receipt pre-read. Reliable replays with known coverage or progress, receipt conflicts and uncertain outcomes verify the exact identity; a missing required receipt or mismatched identity cannot acknowledge a turn. Accepted baseline skips produce no receipt. A recorded turn with no targets writes a `projection_changes_empty` receipt. With `none`, redelivery may reapply; only the current invocation’s receipt can resolve an unknown outcome. Opaque target IDs are unaffected by state field restrictions. Keep receipts while replay is possible. No delivery API or MQ publisher is included.

## Hosted recovery and incident evidence

Follow the [owner lifecycle and proof procedure](greenfield-projection-service.md#owner-lifecycle-and-proof) and [explicit recovery contract](greenfield-projection-contract.md#rabbit-failure-and-explicit-recovery). Record the owner and pause reason, source and commit identity, affected definition and targets, durable progress, write outcome and Rabbit settlement or dead-letter evidence.

1. **Uncertain mutation:** Stop admission. Do not ACK, restart, replay or release ownership while the original operation could still publish or its effect is unknown. Preserve the session and follow the [unknown outcome procedure](greenfield-projection-service.md#unknown-outcome-or-lost-identity). Broker redelivery and marker reads are not proof. Stay offline if proof is unavailable.
2. **Safe retry:** Once the outcome is definitive and retry is permitted, start at the first definition with fresh snapshots. Do not undo earlier commits or let later deliveries overtake the failed one. Record which targets applied or skipped the replay.
3. **Known gap or terminal processing failure:** Keep admission paused. Investigate the cause and establish the source and missing interval independently of target markers. Use `recover` to drain and validate the bounded complete interval before offline application. Recovery does not ACK notifications. A failed interval leaves the owner paused. Never lower markers to repair an overtaken gap; if continuity cannot be proven, rebuild a fresh generation from ordered complete history.
4. **Resume:** After all required intervals succeed and continuity is established, explicitly call `resumeRecovered()` then `start()`. Preserve interval and decision records across handoff. A new owner must inherit any outstanding pause. Record the normal processing and settlement outcome of redelivered notifications.

## Alerts and diagnostics triage

For the v3 adapter playbooks below, capture evidence for the affected contracts:

- Check store availability and transaction health first. Record atomic write failures, retry counts, OCC categories and durable dedupe evidence. Missing required dedupe persistence blocks release.
- Sample indexed router warnings for missing reverse targets and removals. Check for upstream routing drift; do not classify inconsistent hosted membership as a warning.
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

### Playbook D: OCC conflict/transient failures and cache correctness

1. Partition failures by category (`conflict`, `transient`, `terminal`).
2. Verify retryable categories trigger cache eviction and retryable nack/requeue.
3. Verify terminal categories do not spin in infinite retry loops.
4. Confirm state converges after retries and no stale cache entries persist.
5. Validate with worker + contract tests for OCC/cache semantics (B7Y-07, B7Y-08, B7Y-11).

### Playbook E: Hydration/rebuild interrupted near cutover

1. Capture `_projection.status` and current generation before any restart.
2. Determine whether generation is `rebuilding`, `ready`, or rollback-ready.
3. Resume rebuild/hydration; do not force cutover without readiness criteria.
4. If cutover failed, execute rollback-safe switch path and preserve evidence.
5. Confirm status transitions remain valid (`hydrating` -> `ready` -> `rebuilding`/`failed`) and test-matched (B7Y-05, B7Y-06, B7Y-11).

### Playbook F: Global micro-batch (`all`) interruption

1. Determine if interruption happened pre-commit or post-commit.
2. Pre-commit: allow replay of full batch window.
3. Post-commit: verify atomic result + watermark and dedupe prevent double apply.
4. Validate that behavior is projection-global (not lane-local) for all-mode operations.
5. Reconfirm with runtime-v3 matrix integration tests if behavior diverges (B7Y-09, B7Y-11).

## Rollback and recovery expectations

For checkpoint-based adapters, stop consumers, preserve checkpoints and retained dedupe markers, and confirm the previous artifact can read the durable state before rollback. Verify restart from the persisted position and suppression of covered duplicates. Do not edit checkpoints manually.

For hosted deployments, changing binaries cannot resolve an uncertain write or clear an outstanding pause. Follow [hosted recovery](#hosted-recovery-and-incident-evidence) before allowing delivery.

## Package boundary guardrail (hard release gate)

`@redemeine/projection` is definition-only and **must not depend on runtime packages**.

- The private `@redemeine/projection-runtime` v1 workspace has been removed. The boundary check prevents reintroducing the package, its dependencies, or imports in source and tests.
- Production/runtime consumers must import v3 package entrypoints directly:
  - `@redemeine/projection-router-core`
  - `@redemeine/projection-worker-core`
  - `@redemeine/projection-worker-lite`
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

Run these focused suites to validate cross-package integration behavior before full workspace verification.

| Matrix area | Command | Expected evidence |
|---|---|---|
| Router fanout (reverse + persisted links) | `pnpm --dir packages/projection-router-core run test` | Router tests pass for reverse rules + persisted link union, relink remove+add, and warn-and-skip semantics |
| Lane ordering + batching modes | `pnpm --dir packages/projection-worker-core run test` | Worker-core tests pass for per-lane ordering, cross-lane parallelism, and micro-batching modes (`none`/`single`/`all`) |
| Watermark semantics | `pnpm --dir packages/projection-runtime-store-inmemory run test` and `pnpm --dir packages/projection-runtime-store-mongodb run test` | Conformance tests pass for `commitAtomicMany`, `highestWatermark`, `byLaneWatermark`, and rejection semantics |
| Cross-package router+worker+store integration | `pnpm exec jest packages/projection/test/runtime-v3-validation-matrix.integration.test.ts --config jest.config.js` | Matrix integration suite passes for router fanout + worker-core execution against both in-memory and mongodb-backed stores |
| Hosted replay and restart | `pnpm exec jest --runInBand greenfieldRestart` and `pnpm run test:projection-greenfield` | In-memory retry and replay across coordinator restarts; separate Rabbit/Mongo delivery and recovery checks. Progress is target-local, not a polling cutover checkpoint. |

## Worker-lite limitations (intentional, non-blocking)

`@redemeine/projection-worker-lite` is intentionally best-effort and is **not** a release gate for durable runtime guarantees.

- No durable dedupe guarantees
- No transactional/atomic persistence guarantees
- No strong ordering guarantees across process boundaries

Use `@redemeine/projection-worker-core` + runtime stores for production durability semantics.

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

Command:

```bash
pnpm exec jest packages/projection/test --config jest.config.js
```

Evidence to capture:

- Total tests passed/failed.
- Confirmation reverse semantics contract coverage remains green.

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
- Execution path and replay evidence: indexed reverse routing and configured dedupe results; for hosted qualification, target progress, recovery interval, pause/resume decisions and settlement outcomes
- Notes: alerts, warnings, or deviations
