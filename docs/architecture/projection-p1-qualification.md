# Nonsharded projection P1 qualification

The single-coordinator, all-target atomic P1 implementation is retired. This page distinguishes its historical evidence from current standalone store and range checks. Sharding, inbox admission, saga changes, and deployment orchestration are not implemented or certified here.

## Acceptance inventory

| Slice | Contract and scenario evidence | Final qualification command |
| --- | --- | --- |
| `.1` contracts | UUID22, sequence zero, complete commit envelopes, all three builder dedupe strategies, scalar checkpoints and installed declarations | `pnpm run test:projection-consumer-types`; workspace tests and boundaries |
| `.2` reducer/coordinator | Indexed reduction and P/N/Q mixed execution retired; independent lane serialization and cleanup retained | worker package tests |
| `.3` stores | [Unified Mongo](mongo-v3-retirement.md) transactions, history rollback, commit retry and portable values | Mongo store package tests; `pnpm run test:projection-mongo-real` |
| `.4` ordering/transport | Tapeworm complete writer, hinted range and incomplete history | `pnpm run test:projection-real-stack` |
| `.5` store controls | Scoped manual seed, seed storage rollback and membership controls, not adoption | `pnpm run test:projection-real-stack`; `pnpm run test:projection-mongo-real` |

## Indexed executor retirement

`6cbccc77` had **15 transport cases**. This historical table maps the **16** standalone labels at `5a776384` (#206) to the **10 at #207**, plus five earlier retirements. “Retained” describes #207, before the [#208 store removals](mongo-source-turn-retirement.md) and [#210–211 core removals](core-contract-retirement.md).

| Predecessor | Scope at #207 |
| --- | --- |
| `writer-range` | Retained published multi-event write, sliced query, unique hint, IXSCAN and complete bounded read. |
| `retained-gap` | Retained incomplete range rejection, not source discovery. |
| `change-recording-admission`, `joined-binding-admission` | Retired policy and scalar/set admission, including command traces. At #207, core tests still compared recording, field order and changed membership under identical IDs without a store. |
| `reduced-registry` | Retired immutable queue binding and registry hashes. |
| `joined-coverage`, `direct-coverage` | Retired queue/source coverage CAS, conflicts and lost-reply reconciliation. Not the target store's CAS or transaction resolution. |
| `accepted-boundaries`, `invalid-birth`, `missing-B` | Retired B=-1/0/1, birth rejection, missing boundary and high-watermark probes. |
| `B3-joined-manual-seed` | `joined-manual-seed` retains empty links/progress, exact scoped upsert and joined writes/readback at 4–5. No missing-seed gate, adoption restart, approval drift or coverage. |
| `membership-fence-budgets`, `membership-rollback` | Retained Mongo read/write limits, rollback and retry. `candidate-absences` separately names malformed and unobserved rejection without commands, then the original witnessed commit. |
| `membership-cutover` | Retired inventory, collection-option checks, live-target and approval reads. `snapshot-collation` and `invalid-membership-and-retry` name independent store reads, malformed row rejection and failed find/retry. |
| `seed-storage-boundaries`, `seed-storage-rollback` | Retained history, ownership, metadata, envelopes and transaction rollback. |
| `set-gap-attach`, `native-seeded-attach`, `seed-retry`, `two-joined-definition-bindings`, `mixed-definition-bindings` | Retired. No indexed seed sequencing, committed-prefix replay, store readiness orchestration or queue coverage after all definitions. |

The current standalone receipt has **eight** scenarios: writer, gap, manual seed, membership rollback, collation, invalid rows/retry, provenance and seed rollback. `indexed` now means indexed range access only. The [authenticated worker receipt](joined-projection-cutover.md) is separate. Core tests still cover routing budgets, target sets and seed descriptors. Witnessed candidate absences, cross-row fence budgets and raw seed write envelopes retired with the source-turn contracts.

No compatibility path remains for manual or polled dispatch, registry-driven definition selection, source-order repair, `none` redelivery, scalar/reverse routing, whole-source replay suppression, indexed discovery/conflict retries, seed failure reconfirmation or worker state diagnostics. Registry manifest validation and dispatch proofs retired in #210. Bounded reads and target-local replay do not establish hosted admission or source continuity. Keep [historical controls](projection-historical-controls.md) isolated, including the native `bf7b198` modifier arm. No performance, rollout or recovery parity is inferred.

## Retired Rabbit evidence

The predecessor at `62eb4b01` recorded **33** cases (15 original, 13 accepted, one membership,
four initialization/binding), not the earlier 24 or 29. None is a current indexed broker test.
The two standalone inventories above are not equivalent broker scenarios.
The [hosted suite](greenfield-projection-qualification.md) independently exercises real Rabbit
and Mongo. It does not establish parity or replace the retired continuity guarantees.

| Predecessor cases | Disposition |
| --- | --- |
| `normal-seq0`, `gap-catchup`, `reconnect-redelivery` | Complete multi-event sequence zero and bounded range reads remain. Hosted `lostAck` and `indexedRecovery` cover replay and explicit offline recovery, not reconnect gap repair. |
| `before-save`, `after-p`, `after-all`, `after-coverage` | Indexed child kill windows retired. Hosted `processDeathBeforeMajority`, `processDeathAfterMajority`, `partialDefinitions` and `joinedProcessDeath` test different failure boundaries. |
| `terminal-poison`, `durable-retry`, `unknown-source-retry` | Hosted `deadLetter` and `retryBeforeSettlement` test malformed inputs and in-delivery retry, not registry rejection or confirmed delayed publication. |
| `reduced-registry`, `joined-rabbit-default-and-recovery`, `direct-rabbit-default` | Standalone admission and coverage also retired. No Rabbit registry/B/coverage admission, pre-ACK coverage gate or trusted probe bypass. |
| `joined-rabbit-indexed-mismatch`, `direct-rabbit-indexed-mismatch` | Optional persisted payload equality and mismatch redelivery retired. |
| `empty-B=-1`, `B0-H0`, `none-redelivery`, `B3-joined-manual-seed` | Manual link seed only. No boundary probe, adoption or pre-B `none` broker redispatch. |
| `unnotified-seq0`, `unnotified-seq1`, `B1-bootstrap`, `restart-unnotified` | Automatic tail and startup/restart recovery retired. Target-local replay cannot repair overtaken gaps. |
| `missing-queue`, `incompatible-topology` | Indexed queue checks retired. Hosted `rejectQueue:*` checks dedicated classic ingress restrictions, not a missing pre-provisioned queue. |
| `invalid-birth`, `retained-gap`, `missing-B` | Only incomplete range rejection remains. |
| `rabbit-set-gap-attach`, `rabbit-native-seeded-attach`, `rabbit-trusted-seeded-attach` | Standalone membership, rollback and seed metadata checks remain. Hosted `seededTurns`, `seededRollback` and `joinedRedelivery` exercise independent delivery behavior. |
| `rabbit-two-joined-definition-bindings`, `rabbit-mixed-definition-bindings` | Indexed multi-definition binding and replay retired; no indexed ACK claim. |

## Real MongoDB compatibility matrix

Run from the repository root on Linux with Docker available (the disposable replica set uses host networking and listens on loopback). Use a clean checkout for qualification evidence:

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter=@redemeine/projection-runtime-store-mongodb... --filter=@redemeine/projection-transport...
for major in 6 8; do
  REDEMEINE_MONGO_MAJOR="$major" pnpm run test:projection-mongo-real || exit
  REDEMEINE_MONGO_MAJOR="$major" pnpm run test:projection-real-stack || exit
  REDEMEINE_MONGO_MAJOR="$major" GREENFIELD_MEASURED=6 pnpm run test:projection-greenfield || exit
done
```

`REDEMEINE_MONGO_MAJOR=6` selects MongoDB 6.0.27; `8` (the default) selects 8.0.14. The transport receipt requires matching `buildInfo` versions, Git SHA, named evidence and cleanup across writer/range, membership and seed storage suites. Hosted RabbitMQ 4.1.4 has its own receipt (`GREENFIELD_RECEIPT`). A receipt from an earlier SHA does not qualify a later commit. See [standalone baseline limitations](projection-accepted-baseline-cutover.md).

Default receipt names under `${TMPDIR:-/tmp}` include the Git SHA and MongoDB version. Receipts are never overwritten; to repeat the same SHA/version, use a fresh `TMPDIR` or distinct paths via `REDEMEINE_ZYFY3_RECEIPT_PATH` (replica set) and `REDEMEINE_ZYFY4_RECEIPT_PATH` (transport). The GitHub Actions workflow `projection-mongo-qualification.yml` runs the same commands per version and uploads the receipts.

## In-memory storage retirement

The V3, source-turn, link and witnessed joined memory stores and their test instances are retired. The unified store and test depot remain. The matrix retains two authored cases in memory and on live Mongo. Mongo V3 watermarks and rejection are retired. The matrix does not establish source-turn or memory fence parity.

## Historical source-progress benchmark

Use only the [isolated checkout and full command](projection-historical-controls.md) at `3f010ef3812f333785ed7d06cf7222074e0b94d5`. Neither benchmark alias exists at current HEAD. Keep all 15 rows together, memory first; do not combine current and pinned observations. The P1 receipt, a verified later CAS report and the measured Node pin remain unavailable. The synthetic CAS tests run only in that isolated checkout and check behavior, not timings.

The harness measures actual in-memory and Mongo store calls. Mongo command monitoring supplies observed database read, write, index, and transaction counts; no synthetic database counts or SLOs are emitted. Results include nearest-rank p50/p95/p99 latency, process memory, BSON bytes, warning counts, none-strategy zero operations, requested logical operations, and actual coverage advances (zero for event/inline/own cases that never call the order port). A separate Mongo **standalone synthetic order-port CAS** case installs exactly one operator-accepted B=-1 baseline with a genuine empty indexed Tapeworm source and readiness probe; its synthetic wakeup and scalar coverage advances are **not** source-backed commit delivery. Its observed setup counts are reported separately from measured CAS counts. The 100,000-row own-record setup uses timed bounded batches and is excluded from commit latency while remaining visible in the receipt; it does not register 100,000 cutover records.

Automatic spill was removed in P1-r7. The benchmark therefore reports the physical Mongo BSON/document capacity rejection envelope for inline metadata and the scalar-row cardinality envelope for `own_record`; it does not claim spill behavior.

## Versioning disposition

The indexed Mongo transport and seed mapper removals are private major changes to `@redemeine/projection-transport` and `@redemeine/projection-worker-core`. The memory retirement is a private major change to `@redemeine/projection-runtime-store-inmemory`, separate from the earlier private worker major. The [public warning type removal](core-contract-retirement.md) in #211 is a separate breaking change to `@redemeine/projection`.
