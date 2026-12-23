# Mongo V3 retirement

Disposition against #208 (`e9dc1cb0`). The private Mongo root now exposes only
`MongoGreenfieldProjectionStore` and its options, registration and resolution types.
No alias, data conversion or migration is supplied. The remaining core contracts do
not provide Mongo persistence. A target marker is not a batch watermark, a scalar
link or a source receipt. See [hosted recovery](greenfield-projection-service.md#owner-lifecycle-and-proof).

## Removed adapter evidence

| #208 suite (cases) | Lost contract |
| --- | --- |
| `MongoProjectionStore` (24), `scaffold` (1) | Independent CRUD, checkpoint and dedupe persistence, bulk/transaction behavior, Immer patch optimization and cache behavior. |
| `MongoProjectionLinkStore` (5) | Scalar link IDs, resolution, mutation and deletion. |
| `MongoProjectionStore.v3-conformance` (8) | Atomic-all results, conflicts, rejection classification, rollback, watermarks and dedupe. |
| `fineGrainedChanges` (3) | Guarded whole-array sets, transaction option overrides and ambiguous atomic-many results. |
| `patch6902ToMongoUpdatePlan` (25), `patchPlanTelemetryReport` (2) | Standalone RFC 6902 planning, fallback, pipeline and telemetry. Remove the fake `patchPlannerStore` benchmark, not a live control. |
| RT3-13 (3 → 2) | Remove only `commitAtomicMany` highest/per-lane watermarks and empty request rejection. Keep authored fanout, replay and FIFO assertions in memory and on real Mongo. |

The fake collections and V3 harness have no remaining subjects. Retain all eight
unified Mongo suites: captured edits, body rejection, contexts, decoded observations,
view modifiers (offline and live), write capacity and `mongoStateDelta`. Preserve
core `sourceWriteContracts`, absence, membership budget, seed and comparator checks
at this revision; see [subsequent core dispositions](core-contract-retirement.md).
The [historical controls](projection-historical-controls.md) remain isolated:
`bf7b198` supplies its own native adapter for the 382-case comparison with the live
candidate and forced-full arm; `3f010ef` remains pinned. No timing inference.

## Real replica set, MongoDB 6 and 8

All five #208 receipt checks retire: `guarded-array-write` and `atomic-many-rollback`
(length conflict and preceding write), `bson-crud` (including Date, signed zero and
delete), `atomic-link-cursor-dedupe` and `oversized-batch-rejection`. The new receipt
requires these distinct observations, not V3 equivalents:

- `unified-same-transaction-commit-retry`: one failed commit, same session and transaction number, one view change, inline progress and one history row.
- `unified-history-rejection-rolls-back-view-and-progress`: history validator fails after the view update; abort and compare durable state and history.
- `unified-portable-bson-after-repair`: remove validator and apply the failed input, checking portable values, marker and history.
- `unified-negative-zero-rejected-before-write`: terminal outcome, read only, unchanged view and history count.

The separate 17 unified observations retain capacity, ambiguity and rollback checks.
The standalone receipt is unchanged: `writer-range`, `retained-gap`, `joined-manual-seed`,
`membership-rollback`, `snapshot-collation`, `invalid-membership-and-retry`,
`seed-storage-boundaries` and `seed-storage-rollback`. Keep the hinted range plan,
seed provenance and invalid/no-write evidence. Rabbit qualification remains separate.

## Authenticated MongoDB 8

Each row applies to A and B in distinct view and engine collections. The operator
can insert a fixture membership; these are not recommended live provisioning roles.

| #208 case | Current evidence |
| --- | --- |
| `new_link_dedupe_collections_empty_before_seed` | `unified_views_engine_empty_before_seed`: fresh view and engine, no link or dedupe collection. |
| `operator_insert_only_worker_read_only_before_turn` | Retain approval marker duplicate and denied-write checks. |
| `scalar_target_updated_by_worker_store` | `unified_member_updated_with_own_progress`: authenticated worker routes a delta through seeded membership and persists the target and cursor. |
| `second_worker_read_only_after_turn_and_link_change` | `both_workers_read_only_after_unsubscribe`: verify removal and progress, then both clients' approval denials. No scalar reassignment. |
