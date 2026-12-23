# Mongo source-turn retirement (#208)

Historical snapshot at #208. See [Mongo V3 retirement](mongo-v3-retirement.md) and [core retirement](core-contract-retirement.md) for subsequent removals and current evidence.

Disposition against #207 (`53950123`, both Mongo majors). This removes a protocol, not a migration or a compatibility layer. The independent CRUD/link and V3 atomic-many adapter and the unified Mongo adapter remain distinct. Neither promises source-wide replay, continuity, receipt lookup or candidate absence fencing.

## Direct replica evidence

The following are the fifteen `sourceCommitRoundTrips` outputs, **not** fifteen unified equivalents:

| #207 key | Disposition |
|---|---|
| inline | Retire cold readiness and inline write-ID trace. Unified inline writes have their own trace. |
| warmInline | Retire readiness reuse and prepared single-write trace. |
| olderInline | Retire legacy first-touch and fallback CAS. Keep independent checkpoint guards. |
| ownOff | Retire source-wide progress writes without recording. |
| ownOn | Retire source-wide progress and feed append. Unified history remains atomic per application. |
| fanout | Retire source fanout trace. Keep real multi-member update and rollback. |
| storeOnly | Retire prepared native hint path. Keep active modifier compiler and isolated historical differential. |
| duplicateEmpty | Retire empty receipt identity, mismatch and replay. |
| ownProgressRace | Retire source sequence contention; retain independent atomic-many conflict rollback. |
| recordedStateBoundary | Retire source hint rejection. Keep portable state validation, invalid evidence/no mutation and unified finalized-state checks. |
| signedZero.off | Retire source delta trace. Keep signed-zero BSON checks independently. |
| signedZero.on | Retire source noop receipt. Keep unified primitive/noop history. |
| signedZero.finalizedNegativeOff | Retire source intermediate hint. Keep finalized signed-zero state checks. |
| dateReplacement.topLevel | Retire native hint; check real Date round-trip through CRUD. |
| dateReplacement.nestedWithScalar | Retire native hint; check nested Date and sibling through CRUD. |

Other replica fields: remove own index, first-touch, none-strategy dedupe counts, source warnings, source capacity attribution, prepared writer identity, source reconciliation (including none/hidden receipts), witnessed snapshots, catalog/preflight, codec and round-trip counts. Keep actual guarded array updates, checkpoint and sibling rollback, transaction concerns, driver retry and BSON safety. Unified tests independently cover size limits, transaction ambiguity, rollback, mutation shapes and replay; no equivalence to the removed feed or source proof. The separate three-case V3 matrix stays required.

## Standalone and authenticated

| #207 scenario | Disposition |
|---|---|
| writer-range | Keep writer, sliced query, hinted unique index and explain. |
| retained-gap | Keep incomplete range result. |
| joined-manual-seed | Keep exact scoped seed and range identity/sequence, not routing proof. |
| membership-fence-budgets | Retire four prepared/unprepared Mongo fence rows; retain core count and byte limits, including repeated snapshot entries 16,384/16,385. |
| membership-rollback | Keep real unified abort and successful retry, not set-v1 row revisions. |
| candidate-absences | Retire witnessed identity and catalog. Keep six malformed inputs and valid control at core validation. |
| snapshot-collation | Keep binary reads against default and collated resources. |
| invalid-membership-and-retry | Keep unsorted row, no writes, failed read and retry on unified Mongo. |
| seed-storage-boundaries | Keep real provenance in membership and history, invalid evidence/no writes. Exercise history limit, ownership, two inheritance modes, metadata and four envelope modes directly at core preparation. Retire decoder, dedupe and replay observations. |
| seed-storage-rollback | Keep real failed history append, no partial effects and successful seeded retry. |

Each authenticated case runs separately for A and B (eight observations). These are collection permissions and independent store checks, not a scoped source snapshot or approval protocol.

| #207 case suffix | Current check |
|---|---|
| `new_link_progress_collections_empty_before_seed` | `new_link_dedupe_collections_empty_before_seed`: both fresh, no source index. |
| `operator_insert_only_worker_read_only_before_turn` | Unchanged approval rights before update. |
| `joined_target_updated_by_worker_store` | `scalar_target_updated_by_worker_store`: resolve link, read target and atomically update with cursor and dedupe. |
| `second_worker_read_only_after_turn_and_link_change` | Both workers still lack approval writes after link replacement. |

The old Mongo and memory conformance factories no longer have an implementation under test. Shared request validation stays executable: `sourceWriteContracts.test.ts` checks malformed metadata, valid Unicode and opaque IDs, receipt identity, obsolete fields, inline target relationships and nonportable state. These checks do not assert persistence or reconciliation.
