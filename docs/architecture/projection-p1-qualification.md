# Nonsharded projection P1 qualification

The single-coordinator, all-target atomic P1 implementation is retired. This page distinguishes its historical evidence from current standalone store and admission checks. Sharding, inbox admission, saga changes, and deployment orchestration are not implemented or certified here.

## Acceptance inventory

| Slice | Contract and scenario evidence | Final qualification command |
| --- | --- | --- |
| `.1` contracts | UUID22, sequence zero, complete commit envelopes, all three dedupe strategies, scalar checkpoints, registry validation, installed declarations | `pnpm run test:projection-consumer-types`; workspace tests and boundaries |
| `.2` reducer/coordinator | Indexed reduction and P/N/Q mixed execution retired; independent lane serialization and cleanup retained | worker package tests |
| `.3` stores | Mongo conformance, snapshot/majority transactions, none zero dedupe operations, inline warning/capacity rejection, unknown outcomes | Mongo store package tests; `pnpm run test:projection-mongo-real` |
| `.4` ordering/transport | Tapeworm complete writer and hinted range, change-recording admission, registry rejection, direct and joined coverage CAS | `pnpm run test:projection-real-stack` |
| `.5` accepted baseline | Explicit B, missing history, joined adoption, seed storage rollback and membership controls | `pnpm run test:projection-real-stack`; `pnpm run test:projection-mongo-real` |

## Indexed executor retirement

`6cbccc77` had **15 transport cases**. The current receipt has **16**, not equivalent scenarios:

| Predecessor | Current scope |
| --- | --- |
| `writer-range`, `reduced-registry`, `invalid-birth`, `retained-gap`, `missing-B` | Retained writer, index, range, registry, birth and retention checks. |
| `change-recording-admission` | Five manifest/proof policies at the admission port; no worker write or ordering trace. |
| `joined-coverage`, `direct-coverage` | Explicit CAS and lost replies, conflicts and approval drift; no projected state, predecessor dispatch or gap repair. |
| `accepted-boundaries`, `B3-joined-manual-seed` | B=-1/0/1 and H probes, missing/manual scoped link and adoption restart. No mixed projection writes, first-touch or restart dedupe. |
| `set-gap-attach`, `native-seeded-attach`, `seed-retry`, `two-joined-definition-bindings`, `mixed-definition-bindings` | Retired. No indexed seed sequencing, committed-prefix replay, store readiness orchestration or queue coverage after all definitions. |

Six separately named checks cover retained lower-level behavior: `membership-fence-budgets`, `membership-rollback`, `joined-binding-admission`, `membership-cutover`, `seed-storage-boundaries` and `seed-storage-rollback`. The separate Mongo store receipt's **15 round-trip outputs** exercise direct requests and captures (cold/warm/legacy, recording, fanout, write races, empty receipt identity, own progress, signed zero, strict boundaries and Date replacement), not executor plans.

No compatibility path remains for manual or polled dispatch, registry-driven definition selection, source-order repair, `none` redelivery, scalar/reverse routing, whole-source replay suppression, indexed discovery/conflict retries, seed failure reconfirmation or worker state diagnostics. Existing ports, registries and digest checks are not a hosted admission or continuity guarantee. Keep [historical controls](projection-historical-controls.md) isolated, including the native `bf7b198` modifier arm. No performance, rollout or recovery parity is inferred.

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
| `reduced-registry`, `joined-rabbit-default-and-recovery`, `direct-rabbit-default` | Standalone binding, approval drift, CAS conflicts, lost coverage reply, direct and joined admission remain. No Rabbit registry/B/coverage admission, pre-ACK coverage gate or trusted probe bypass. |
| `joined-rabbit-indexed-mismatch`, `direct-rabbit-indexed-mismatch` | Optional persisted payload equality and mismatch redelivery retired. |
| `empty-B=-1`, `B0-H0`, `none-redelivery`, `B3-joined-manual-seed` | Standalone boundary probes, missing seed rejection and scoped link adoption remain. No pre-B `none` broker redispatch. |
| `unnotified-seq0`, `unnotified-seq1`, `B1-bootstrap`, `restart-unnotified` | Automatic tail and startup/restart recovery retired. Target-local replay cannot repair overtaken gaps. |
| `missing-queue`, `incompatible-topology` | Indexed queue checks retired. Hosted `rejectQueue:*` checks dedicated classic ingress restrictions, not a missing pre-provisioned queue. |
| `invalid-birth`, `retained-gap`, `missing-B` | Retained as live Mongo source and admission checks. |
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

`REDEMEINE_MONGO_MAJOR=6` selects MongoDB 6.0.27; `8` (the default) selects 8.0.14. The transport receipt requires matching `buildInfo` versions, Git SHA, named evidence and cleanup across admission, membership and seed storage suites. Hosted RabbitMQ 4.1.4 has its own receipt (`GREENFIELD_RECEIPT`). A receipt from an earlier SHA does not qualify a later commit. See [standalone baseline limitations](projection-accepted-baseline-cutover.md).

Default receipt names under `${TMPDIR:-/tmp}` include the Git SHA and MongoDB version. Receipts are never overwritten; to repeat the same SHA/version, use a fresh `TMPDIR` or distinct paths via `REDEMEINE_ZYFY3_RECEIPT_PATH` (replica set) and `REDEMEINE_ZYFY4_RECEIPT_PATH` (transport). The GitHub Actions workflow `projection-mongo-qualification.yml` runs the same commands per version and uploads the receipts.

## In-memory storage retirement

The V3, source-turn, link and witnessed joined memory stores and their test instances are retired. The unified store and test depot remain. The matrix now has three cases, not four: authored execution in memory and on live Mongo, plus Mongo fixture watermarks and rejection. The 16 standalone labels are unchanged, but membership fence budgets and seed storage now exercise Mongo only. They do not establish unified memory fence or seed parity.

## Historical source-progress benchmark

Use only the [isolated checkout and full command](projection-historical-controls.md) at `3f010ef3812f333785ed7d06cf7222074e0b94d5`. Neither benchmark alias exists at current HEAD. Keep all 15 rows together, memory first; do not combine current and pinned observations. The P1 receipt, a verified later CAS report and the measured Node pin remain unavailable. Current synthetic CAS tests check behavior, not timings.

The harness measures actual in-memory and Mongo store calls. Mongo command monitoring supplies observed database read, write, index, and transaction counts; no synthetic database counts or SLOs are emitted. Results include nearest-rank p50/p95/p99 latency, process memory, BSON bytes, warning counts, none-strategy zero operations, requested logical operations, and actual coverage advances (zero for event/inline/own cases that never call the order port). A separate Mongo **standalone synthetic order-port CAS** case installs exactly one operator-accepted B=-1 baseline with a genuine empty indexed Tapeworm source and readiness probe; its synthetic wakeup and scalar coverage advances are **not** source-backed commit delivery. Its observed setup counts are reported separately from measured CAS counts. The 100,000-row own-record setup uses timed bounded batches and is excluded from commit latency while remaining visible in the receipt; it does not register 100,000 cutover records.

Automatic spill was removed in P1-r7. The benchmark therefore reports the physical Mongo BSON/document capacity rejection envelope for inline metadata and the scalar-row cardinality envelope for `own_record`; it does not claim spill behavior.

## Versioning disposition

The memory retirement is a private major change to `@redemeine/projection-runtime-store-inmemory`, separate from the earlier private worker major. No public bump is requested.
