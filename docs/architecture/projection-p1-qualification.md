# Nonsharded projection P1 qualification

This qualification applies only to the single-coordinator, all-target atomic P1 implementation. Sharding, inbox admission, saga changes, and deployment orchestration are not implemented or certified here.

## Acceptance inventory

| Slice | Contract and scenario evidence | Final qualification command |
| --- | --- | --- |
| `.1` contracts | UUID22, sequence zero, complete commit envelopes, all three dedupe strategies, scalar checkpoints, registry validation, installed declarations | `pnpm run test:projection-consumer-types`; workspace tests and boundaries |
| `.2` reducer/coordinator | Multi-event reduction, target/no-target, P/N/Q mixed strategies, lane overlap, atomic request construction, links and conflicts | projection runtime/worker package tests; workspace tests |
| `.3` stores | Shared in-memory/Mongo conformance, snapshot/majority transactions, none zero dedupe operations, inline warning/capacity rejection, unknown outcomes | `pnpm run test:projection-mongo-real` |
| `.4` ordering/transport | Tapeworm complete writer and hinted range, change-recording admission, registry rejection, direct and joined coverage CAS | `pnpm run test:projection-real-stack` |
| `.5` accepted baseline | Explicit B, missing history, joined adoption, seed rollback, membership and multi-definition coordinator replay | `pnpm run test:projection-real-stack`; `pnpm run test:projection-mongo-real` |

## Retired Rabbit evidence

The predecessor at `62eb4b01` recorded **33** cases (15 original, 13 accepted, one membership,
four initialization/binding), not the earlier 24 or 29. None is a current indexed broker test.
The current transport receipt names 15 standalone checks, not 15 equivalent broker scenarios.
The [hosted suite](greenfield-projection-qualification.md) independently exercises real Rabbit
and Mongo. It does not establish parity or replace the retired continuity guarantees.

| Predecessor cases | Disposition |
| --- | --- |
| `normal-seq0`, `gap-catchup`, `reconnect-redelivery` | Complete multi-event sequence zero and explicit coordinator gap reads remain. Hosted `lostAck` and `indexedRecovery` cover replay and explicit offline recovery, not reconnect gap repair. |
| `before-save`, `after-p`, `after-all`, `after-coverage` | Indexed child kill windows retired. Hosted `processDeathBeforeMajority`, `processDeathAfterMajority`, `partialDefinitions` and `joinedProcessDeath` test different failure boundaries. |
| `terminal-poison`, `durable-retry`, `unknown-source-retry` | Hosted `deadLetter` and `retryBeforeSettlement` test malformed inputs and in-delivery retry, not registry rejection or confirmed delayed publication. |
| `reduced-registry`, `joined-rabbit-default-and-recovery`, `direct-rabbit-default` | Standalone binding, approval drift, CAS conflicts, lost coverage reply, direct and joined durable writes remain. No Rabbit registry/B/coverage admission, pre-ACK coverage gate or trusted probe bypass. |
| `joined-rabbit-indexed-mismatch`, `direct-rabbit-indexed-mismatch` | Optional persisted payload equality and mismatch redelivery retired. |
| `empty-B=-1`, `B0-H0`, `none-redelivery`, `B3-joined-manual-seed` | Standalone boundary probes, post-B duplicate semantics, seed rejection, first-touch update and restart replay remain. No pre-B `none` broker redispatch. |
| `unnotified-seq0`, `unnotified-seq1`, `B1-bootstrap`, `restart-unnotified` | Automatic tail and startup/restart recovery retired. Standalone coordinator tests submit commits explicitly. Target-local replay cannot repair overtaken gaps. |
| `missing-queue`, `incompatible-topology` | Indexed queue checks retired. Hosted `rejectQueue:*` checks dedicated classic ingress restrictions, not a missing pre-provisioned queue. |
| `invalid-birth`, `retained-gap`, `missing-B` | Retained as live Mongo source and admission checks. |
| `rabbit-set-gap-attach`, `rabbit-native-seeded-attach`, `rabbit-trusted-seeded-attach` | Standalone membership, provider counts, rollback, seed proof and replay remain. Hosted `seededTurns`, `seededRollback` and `joinedRedelivery` exercise independent delivery behavior. |
| `rabbit-two-joined-definition-bindings`, `rabbit-mixed-definition-bindings` | Standalone port readiness, committed prefix, retry, delta and coverage retained; no indexed ACK claim. |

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

`REDEMEINE_MONGO_MAJOR=6` selects MongoDB 6.0.27; `8` (the default) selects 8.0.14. The transport receipt requires matching `buildInfo` versions, Git SHA, named evidence and cleanup across indexed, membership and initialization suites. Hosted RabbitMQ 4.1.4 has its own receipt (`GREENFIELD_RECEIPT`). A receipt from an earlier SHA does not qualify a later commit. See [standalone baseline limitations](projection-accepted-baseline-cutover.md).

Default receipt names under `${TMPDIR:-/tmp}` include the Git SHA and MongoDB version. Receipts are never overwritten; to repeat the same SHA/version, use a fresh `TMPDIR` or distinct paths via `REDEMEINE_ZYFY3_RECEIPT_PATH` (replica set) and `REDEMEINE_ZYFY4_RECEIPT_PATH` (transport). The GitHub Actions workflow `projection-mongo-qualification.yml` runs the same commands per version and uploads the receipts.

## Source-progress benchmark

Run exactly once for a qualification HEAD:

```sh
pnpm run bench:projection-source-progress -- \
  --events-per-commit 1,10,100 \
  --inline-source-counts 1000,1001 \
  --own-record-source-cardinalities 10000,100000 \
  --samples 30 \
  --seed-batch-size 1000
```

The harness measures actual in-memory and Mongo store calls. Mongo command monitoring supplies observed database read, write, index, and transaction counts; no synthetic database counts or SLOs are emitted. Results include nearest-rank p50/p95/p99 latency, process memory, BSON bytes, warning counts, none-strategy zero operations, requested logical operations, and actual coverage advances (zero for event/inline/own cases that never call the order port). A separate Mongo **standalone synthetic order-port CAS** case installs exactly one operator-accepted B=-1 baseline with a genuine empty indexed Tapeworm source and readiness probe; its synthetic wakeup and scalar coverage advances are **not** source-backed commit delivery. Its observed setup counts are reported separately from measured CAS counts. The 100,000-row own-record setup uses timed bounded batches and is excluded from commit latency while remaining visible in the receipt; it does not register 100,000 cutover records.

Automatic spill was removed in P1-r7. The benchmark therefore reports the physical Mongo BSON/document capacity rejection envelope for inline metadata and the scalar-row cardinality envelope for `own_record`; it does not claim spill behavior.

## Versioning disposition

The indexed Rabbit removal is a private major change to `@redemeine/projection-transport` only. Other inherited changesets, including `initial-release.md` and the saga changesets, are unrelated. This slice does not alter `packages/saga` or `packages/saga-runtime`.
