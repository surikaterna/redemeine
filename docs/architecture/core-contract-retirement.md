# Runtime-core contract retirement (#210)

`redemeine-50t2.55.26` removes 50 private root exports (42 type-only, eight runtime values) after the [Mongo V3 retirement](mongo-v3-retirement.md). This is a breaking deletion, not a migration adapter. External custom consumers are unknown. Historical receipts describe their original revisions only.

## What goes away

- The generic document/link store interfaces, write envelopes, durable dedupe keys and retention, RFC6902 store writes, failure taxonomy, atomic-many and watermarks. The five `contracts.test.ts` cases exercised these shapes and fake stores, not the unified executor.
- Queue manifests, digest checks, immutable registry binding and identity comparisons, recording-policy comparison, start anchors, cutover scopes, dispatch admission and coverage advance. Seven `sourceCommitContracts.test.ts` cases leave with the mock order port and registry, as do the installed manifest identity, selector and anchor type checks.
- Dispatch proofs and mismatch errors. All five transport `dispatchBinding.test.ts` cases retire: canonical comparison and anchor isolation, #207's reversed-selector and dropped-definition controls, and both membership/recording policy comparisons. Manifest-only null-prototype JSON acceptance disappears with its last caller.

Target-local replay does **not** establish queue coverage, source continuity, registry stability, payload equality or repair of a missed earlier commit. No replacement guarantees, deployment approval or timing conclusions follow.

## What remains

- Source payloads still require finite, acyclic JSON with plain records, dense arrays and enumerable data properties. Direct and source-envelope tests distinguish cross-realm objects and shared subtrees from null prototypes, accessors, hidden fields, symbols, cycles and invalid numbers.
- Complete bounded reads still check capability, source identity, ordering, continuation, pagination, byte accounting and oversized/incomplete results. Tapeworm reader tests and real hinted-index reads remain independent of admission.
- Checkpoint and cursor subscriptions, builder deduplication, worker registration and dispatch, live routing, join seed integrity, unified stores, history and the shared modifier compiler remain. The installed consumer checks both declaration modes, ESM imports and the CommonJS require boundary. Core remains import-only.
- Source-turn, receipt, capture-only, membership fence and warning cleanup belong to the separate `redemeine-50t2.55.27` assessment. Their tests, including the #206/#208 shared controls, remain here.
